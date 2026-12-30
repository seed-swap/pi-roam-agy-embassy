// Sees to it that every run of an AGY conversation ends in an outcome for its watches. The Stop hook reports final
// answers; this covers all the ways one never comes: a background task that dies (AGY starts no turn and fires no hook
// then), a worker that exits or is stopped, a callback that didn't arrive, a restart of Pi Roam, and work that hangs.

import {
	BACKGROUND_CONTEXT,
	isChordError,
	type Reference,
	reportError,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import {
	type AgyActivity,
	PendingTaskLogCache,
	readAgyConversation,
	readCanceledTaskTitles,
	readHookSession,
	readUnfinishedTasks,
} from "./agy-discovery.ts";
import type { AgyRun, EmbassyStore } from "./contract.ts";
import { deliverToWatches, EMBASSY_AUTHOR, type Outcome } from "./delivery.ts";

/** How often open runs are looked at; one look costs a small file and one indexed row per run. */
const SWEEP_MS = 5_000;

/** How long a conversation must be at rest before its run counts as over, so the Stop callback always goes first. */
const REST_GRACE_MS = 5_000;

/** How long an AGY that isn't our worker may take to show that it took a prompt. */
const START_GRACE_MS = 60_000;

/** How long a run may give no sign of life. Above any usual build or test run, which is silent while it works. */
const QUIET_LIMIT_MS = 30 * 60 * 1_000;

/** How long a run may take at all, for one that keeps itself busy by polling a hung task. */
const RUN_LIMIT_MS = 6 * 60 * 60 * 1_000;

/** Time limits of the supervisor, overridable in tests. */
export type SupervisorLimits = {
	readonly sweepMs?: number;
	readonly restGraceMs?: number;
	readonly quietLimitMs?: number;
	readonly runLimitMs?: number;
};

/** Metadata baseline of one pending task's own log file used to confirm real byte growth. */
type TaskLogBaseline = { readonly dev: number; readonly ino: number; readonly size: number };

/** Why a run ended without an answer. `detail` may quote Gemini, so only sessions it may write to get to see it. */
export type EndReason = { readonly reason: string; readonly detail?: string };

/** What the supervisor asks of the transports. */
export interface RunHosts {
	/** What the conversation is doing, as the run's host can tell, and when it last gave a sign of life (epoch ms). */
	observe(conversationId: string, host?: AgyRun["host"]): { activity: AgyActivity; lastSignAt: number };
	/** Whether a worker process of ours still holds the conversation. */
	hasWorker(conversationId: string): boolean;
	/** Why the conversation's last prompt ended abnormally, if it did. */
	failureOf(conversationId: string): string | undefined;
	/** Ends what we run of the conversation, giving `why` as the reason, and says what that was. */
	stop(conversationId: string, why: string): Promise<"worker" | "window" | "nothing">;
}

/** What giving up did to the work, for the agent that has to look into it. */
const LEFT_OF_WORK = {
	worker: "the embassy stopped its agy worker, and the worker's tasks with it",
	window: "the embassy closed only its own window; the work itself is in agy's shared server and may still be running",
	nothing: "nothing was stopped; the work isn't in an agy of the embassy's and may still be running",
	failed: "the embassy tried to stop it and failed, so it may still be running",
};

/** How much of a task's command a notice quotes, and how many tasks it names. */
const COMMAND_MAX = 500;
const TASKS_MAX = 5;

/** Watches over the open runs in the store and settles those that ended or hang. */
export class RunSupervisor {
	readonly #runtime: () => ServerRuntime;
	readonly #store: Reference<typeof EmbassyStore>;
	readonly #embassyDir: string;
	readonly #hosts: RunHosts;
	readonly #sweepMs: number;
	readonly #restGraceMs: number;
	readonly #quietLimitMs: number;
	readonly #runLimitMs: number;
	/** When each run was first seen at rest. */
	readonly #restingSince = new Map<string, number>();
	/** Last observed metadata of each still-pending task's known AGY log per open run. */
	readonly #taskLogs = new Map<string, Map<string, TaskLogBaseline>>();
	/** Latest time a still-pending task's own log showed confirmed byte growth per open run. */
	readonly #taskActivityAt = new Map<string, number>();
	/** Metadata-invalidated cache of pending task IDs so 5s sweeps avoid reparsing full transcripts. */
	readonly #pendingTaskCache = new PendingTaskLogCache();
	#timer: NodeJS.Timeout | undefined;
	#sweeping = false;

	constructor(args: {
		runtime: () => ServerRuntime;
		store: Reference<typeof EmbassyStore>;
		embassyDir: string;
		hosts: RunHosts;
		limits?: SupervisorLimits;
	}) {
		this.#runtime = args.runtime;
		this.#store = args.store;
		this.#embassyDir = args.embassyDir;
		this.#hosts = args.hosts;
		this.#sweepMs = args.limits?.sweepMs ?? SWEEP_MS;
		this.#restGraceMs = args.limits?.restGraceMs ?? REST_GRACE_MS;
		this.#quietLimitMs = args.limits?.quietLimitMs ?? QUIET_LIMIT_MS;
		this.#runLimitMs = args.limits?.runLimitMs ?? RUN_LIMIT_MS;
	}

	/** Starts looking at the open runs, also those a previous Pi Roam process left behind. */
	start(): void {
		this.#timer = setInterval(() => {
			if (this.#sweeping) return;
			this.#sweeping = true;
			this.#sweep()
				.catch((error) => this.#report("agy-embassy: could not check the open runs", error))
				.finally(() => {
					this.#sweeping = false;
				});
		}, this.#sweepMs);
		this.#timer.unref();
	}

	/** Stops looking; open runs stay on disk for the next start. */
	shutdown(): void {
		clearInterval(this.#timer);
	}

	/**
	 * Ends the conversation's run with a notice of `reason` to its watches, except those of session `except`. Resolves
	 * once the run is taken; waking the sessions goes on by itself.
	 */
	async settle(conversationId: string, why: EndReason, except?: SessionId): Promise<void> {
		const runs = await this.#store.openRuns({}, BACKGROUND_CONTEXT);
		const run = runs.find((open) => open.agyConversationId === conversationId);
		if (run !== undefined) await this.#settleWith(run, this.#notice(run, why), { except });
	}

	/** Looks at every open run once and settles those that are over or past a limit. */
	async #sweep(): Promise<void> {
		await this.#adoptWatched();
		const runs = await this.#store.openRuns({}, BACKGROUND_CONTEXT);
		const openIds = new Set(runs.map((run) => run.id));
		this.#pendingTaskCache.retain(new Set(runs.map((run) => run.agyConversationId)));
		for (const id of this.#restingSince.keys()) {
			if (!openIds.has(id)) this.#restingSince.delete(id);
		}
		for (const id of this.#taskLogs.keys()) {
			if (!openIds.has(id)) this.#taskLogs.delete(id);
		}
		for (const id of this.#taskActivityAt.keys()) {
			if (!openIds.has(id)) this.#taskActivityAt.delete(id);
		}
		const now = Date.now();
		for (const run of runs) {
			const conversationId = run.agyConversationId;
			const seen = this.#hosts.observe(conversationId, run.host);

			if (seen.activity !== "rest") {
				this.#restingSince.delete(run.id);
				// A healthy long-running native background task can grow its own log while AGY's model/transcript stay idle.
				const taskSignAt = this.#observeTaskLogGrowth(run, now);
				const lastSignAt = Math.max(seen.lastSignAt, taskSignAt);
				const reason = this.#pastLimit(run, { activity: seen.activity, lastSignAt }, now);
				if (reason === null) continue;
				// Someone has to look into this, so the anti-loop cap doesn't hold it back. It can't drive a fast loop
				// either: it takes a whole limit to get here.
				await this.#settleWith(run, this.#giveUp(run, reason, lastSignAt), { evenCapped: true });
				continue;
			}

			// At rest. Not over yet if its turn hasn't begun.
			const hook = readHookSession(this.#embassyDir, conversationId);
			const unfinished = hook !== null && hook.status !== "idle";
			const begun = run.host === "acp" || unfinished || seen.lastSignAt >= run.startedAt;
			if (!begun && now - run.startedAt < START_GRACE_MS) continue;

			// Count from the last sign of life too: a short turn may begin and end between two looks.
			const restingSince = this.#restingSince.get(run.id) ?? now;
			this.#restingSince.set(run.id, restingSince);
			if (now - Math.max(restingSince, seen.lastSignAt) < this.#restGraceMs) continue;
			await this.#settleAtRest(run);
		}
	}

	/** Opens a run for each watched conversation that is at work without one, such as a person's own `agy` session. */
	async #adoptWatched(): Promise<void> {
		const watches = await this.#store.listWatches({}, BACKGROUND_CONTEXT);
		if (watches.length === 0) return;
		for (const conversationId of new Set(watches.map((watch) => watch.agyConversationId))) {
			if (this.#hosts.observe(conversationId).activity === "rest") continue;
			const host = this.#hosts.hasWorker(conversationId) ? "acp" : "shared";
			await this.#store.adoptRun({ agyConversationId: conversationId, host }, BACKGROUND_CONTEXT);
		}
	}

	/**
	 * Checks metadata of still-pending tasks' known AGY log files for `run` and returns the latest time confirmed byte
	 * growth was observed (or `0` if none). Uses cached pending IDs invalidated by transcript/messages metadata so
	 * steady-state sweeps only stat per-task logs, and isolates transient filesystem errors so other runs never stall.
	 */
	#observeTaskLogGrowth(run: AgyRun, now: number): number {
		let pending: ReturnType<PendingTaskLogCache["readPendingLogs"]>;
		try {
			pending = this.#pendingTaskCache.readPendingLogs(run.agyConversationId);
		} catch (error) {
			this.#report(`agy-embassy: could not inspect task logs for ${run.agyConversationId}`, error);
			return this.#taskActivityAt.get(run.id) ?? 0;
		}
		const baselines = this.#taskLogs.get(run.id) ?? new Map<string, TaskLogBaseline>();
		this.#taskLogs.set(run.id, baselines);

		const pendingNames = new Set(pending.map((task) => task.name));
		for (const name of baselines.keys()) {
			if (!pendingNames.has(name)) baselines.delete(name);
		}

		for (const task of pending) {
			if (task.log === undefined) {
				baselines.delete(task.name);
				continue;
			}
			const { dev, ino, size } = task.log;
			const prev = baselines.get(task.name);
			if (prev === undefined || prev.dev !== dev || prev.ino !== ino || size < prev.size) {
				// First sight, inode rotation, or truncation: establish the new baseline; growth counts on a later increase.
				baselines.set(task.name, { dev, ino, size });
				continue;
			}
			if (size > prev.size) {
				baselines.set(task.name, { dev, ino, size });
				this.#taskActivityAt.set(run.id, now);
			}
		}

		return this.#taskActivityAt.get(run.id) ?? 0;
	}

	/** Why a working run must end now, or `null` while it is within its limits. The 6h hard cap takes priority. */
	#pastLimit(run: AgyRun, seen: { activity: AgyActivity; lastSignAt: number }, now: number): string | null {
		const work = seen.activity === "background" ? "a background task" : "its turn";
		if (now - run.startedAt >= this.#runLimitMs) {
			return `${work} was still running after ${duration(this.#runLimitMs)} in total`;
		}
		if (now - Math.max(run.startedAt, seen.lastSignAt) >= this.#quietLimitMs) {
			return `${work} was still running after ${duration(this.#quietLimitMs)} without a sign of life`;
		}
		return null;
	}

	/** Settles a run whose conversation is at rest: with its answer if the hook saw one, else with a notice. */
	async #settleAtRest(run: AgyRun): Promise<void> {
		const conversationId = run.agyConversationId;
		const hook = readHookSession(this.#embassyDir, conversationId);
		const answered = hook?.status === "idle" && !hook.corrected && hook.updatedAt >= run.startedAt;
		if (!answered) return this.#settleWith(run, this.#notice(run, this.#explain(run)));
		// The turn did end properly; only the hook's callback got lost, for instance while Pi Roam restarted.
		const last = readAgyConversation({ conversationId, limit: 1 }).messages.at(-1);
		const answer = last?.role === "assistant" ? last.content.trim() : "";
		await this.#settleWith(run, {
			headline: "turn finished (reported late)",
			words: answer || "(No final text response.)",
		});
	}

	/** Says, as far as it is known, why a run at rest has no final answer. */
	#explain(run: AgyRun): EndReason {
		const conversationId = run.agyConversationId;
		if (run.host === "acp") {
			const failure = this.#hosts.failureOf(conversationId);
			if (failure !== undefined) return { reason: failure };
			if (!this.#hosts.hasWorker(conversationId)) {
				return { reason: "its agy worker process is gone, probably because Pi Roam restarted" };
			}
		}
		const canceled = readCanceledTaskTitles(conversationId, run.startedAt);
		if (canceled.length > 0) {
			// The titles are Gemini's own.
			const detail = `agy reported: ${canceled.join("; ")}.`;
			return { reason: "a background task was cancelled and agy took no further turn", detail };
		}
		const hook = readHookSession(this.#embassyDir, conversationId);
		if (hook === null || hook.status === "idle") return { reason: "agy never showed that it took the message" };
		return {
			reason:
				hook.status === "background"
					? "its background task ended and agy took no further turn"
					: "its turn ended without agy reporting a result",
		};
	}

	/**
	 * Gathers what an agent needs to find out why `run` got past its limit. The returned function, for once the run is
	 * taken, stops what we run of it, which gives its memory back, and describes the failure. All reading comes before:
	 * AGY may report the tasks as cancelled when it is stopped, and an error after the taking would lose the notice.
	 */
	#giveUp(run: AgyRun, reason: string, lastSignAt: number): () => Promise<Outcome> {
		const conversationId = run.agyConversationId;
		const tasks = readUnfinishedTasks(conversationId).slice(-TASKS_MAX);
		const cwd = readHookSession(this.#embassyDir, conversationId)?.cwd;
		const time = (ms: number) => new Date(ms).toISOString();
		const commands = tasks.map(({ name, description }) => {
			const cut = description.length > COMMAND_MAX ? `${description.slice(0, COMMAND_MAX)}…` : description;
			return `${name} is: ${cut}`;
		});
		const words = [...commands, this.#lastMessage(conversationId)].join("\n\n");
		return async () => {
			const left = await this.#hosts.stop(conversationId, reason).catch((error) => {
				reportError(`agy-embassy: could not stop the work of ${conversationId}`, error, BACKGROUND_CONTEXT);
				return "failed" as const;
			});
			const facts = [
				`Reason: ${reason}.`,
				`- Conversation: ${conversationId}`,
				...(cwd ? [`- Folder: ${cwd}`] : []),
				`- Run started, or was first seen by the embassy: ${time(run.startedAt)}`,
				`- Last sign of life: ${lastSignAt > 0 ? time(lastSignAt) : "unknown"}`,
				...tasks.map(
					({ name, log }) =>
						`- Task that agy hasn't reported as ended: ${name}${log ? `, log ${log.path} (last written ${time(log.writtenAt)})` : ""}`,
				),
				`- The work now: ${LEFT_OF_WORK[left]}.`,
				"",
				"What to do: read the conversation with janbam__agyembassy__read, look at the task's log and at whether its process still runs, fix the cause, then continue with janbam__agyembassy__send.",
			];
			return { headline: "ERROR: the embassy gave up waiting", facts: facts.join("\n"), words };
		};
	}

	/** Quotes the last thing Gemini said. */
	#lastMessage(conversationId: string): string {
		const last = readAgyConversation({ conversationId, limit: 1 }).messages.at(-1);
		return last?.role === "assistant"
			? `Its last message${last.createdAt ? ` (${last.createdAt})` : ""} was:\n\n${last.content.trim()}`
			: "It wrote nothing after the last message it got.";
	}

	/** Describes a run that ended without a final report. */
	#notice(run: AgyRun, why: EndReason): Outcome {
		const said = this.#lastMessage(run.agyConversationId);
		return {
			headline: "stopped without a final report",
			facts: `Reason: ${why.reason}.\nIts work so far is kept; janbam__agyembassy__send continues the conversation.`,
			words: why.detail === undefined ? said : `${why.detail}\n\n${said}`,
		};
	}

	/**
	 * Takes `run` with its watches and wakes their sessions with `outcome`, except session `except`; with `evenCapped`
	 * also those the anti-loop cap keeps silent. Does nothing if someone else settles the run or a newer one took its
	 * place, so an `outcome` that is a function is only called once the run is ours.
	 */
	async #settleWith(
		run: AgyRun,
		outcome: Outcome | (() => Promise<Outcome>),
		options: { except?: SessionId; evenCapped?: boolean } = {},
	): Promise<void> {
		const { agyConversationId, id: runId } = run;
		const taken = await this.#store.takeOutcome({ agyConversationId, runId, ...options }, BACKGROUND_CONTEXT);
		if (taken.run === null) return;
		const told = typeof outcome === "function" ? await outcome() : outcome;
		const delivery = async () => {
			await deliverToWatches({
				runtime: this.#runtime(),
				store: this.#store,
				conversationId: agyConversationId,
				watches: taken.watches,
				outcome: told,
				gemini: await this.#store.geminiPerson({}, BACKGROUND_CONTEXT),
				author: EMBASSY_AUTHOR,
				requestId: `agy:run:${runId}`,
				evenCapped: options.evenCapped === true,
			});
			await this.#store.closeRun({ runId }, BACKGROUND_CONTEXT);
		};
		this.#detach(delivery());
	}

	/** Lets a settlement go on by itself: a sleeping session may take a minute to wake, and other runs wait. */
	#detach(settling: Promise<void>): void {
		settling.catch((error) => this.#report("agy-embassy: could not settle a run", error));
	}

	/** Reports a failure, except of work cut off because the plugin unloads: its run stays open for the next start. */
	#report(what: string, error: unknown): void {
		if (!isChordError(error, "released")) reportError(what, error, BACKGROUND_CONTEXT);
	}
}

/** Writes a time span as people say it. */
function duration(ms: number): string {
	if (ms < 120_000) return `${Math.round(ms / 1_000)} seconds`;
	return ms < 7_200_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 3_600_000)} hours`;
}
