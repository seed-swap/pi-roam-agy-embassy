// Orchestrates Pi Roam -> AGY interactions behind the swappable `AgyTransport` boundary (`AcpTransport` primary +
// persistent one-strike circuit breaker + `TmuxTransport` fallback), unified mid-turn steer/idle-resume delivery,
// and lightweight zero-pin `@Gemini` mention routing from active session workers.

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import {
	type AdmitSelf,
	allow,
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	constant,
	contribute,
	deny,
	epochNow,
	type FacetHost,
	forbidden,
	invalid,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
	reportError,
	type SessionId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { admitOwner, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { hasSessionTick } from "./access.ts";
import { AcpTransport, type AgyTransport } from "./acp-transport.ts";
import {
	type AgyActivity,
	listAgyAgents,
	listAgyConversations,
	observeAgyConversation,
	readAgyConversation,
	readHookSession,
	searchAgyConversations,
} from "./agy-discovery.ts";
import { resolveActiveTransport } from "./circuit.ts";
import {
	type AgyRun,
	EmbassyFeed,
	EmbassyPeers,
	EmbassyStore,
	type InboxMode,
	type OptionalWatchMode,
	type RunWatch,
	TURNS_MAX,
} from "./contract.ts";
import { WAKE_PREFIX } from "./delivery.ts";
import { hasGeminiMention } from "./mentions.ts";
import { embassyPlugin } from "./plugin.ts";
import { recordRest, resolveEmbassyDir } from "./store.ts";
import { type RunHosts, RunSupervisor, type SupervisorLimits } from "./supervisor.ts";
import { TmuxTransport } from "./tmux-transport.ts";

/** Delay before the idle-race guard checks whether a mid-turn queued message was picked up by AGY hooks. */
const IDLE_RACE_PROMOTE_MS = 2_500;

/** Optional factory overrides for testing `AcpTransport` / `TmuxTransport` cleanly without spawning real `agy`. */
export type TransportOverrides = {
	readonly acpCommand?: string;
	readonly acpLeadingArgs?: readonly string[];
	readonly agentsCommand?: string;
	readonly agentsLeadingArgs?: readonly string[];
	readonly tmuxSocket?: string;
	readonly tmuxCommand?: string;
	readonly idleRacePromoteMs?: number;
	readonly supervisor?: SupervisorLimits;
};

/** Reads optional test transport overrides from env vars so `testServer` tests can inject deterministic stubs. */
function readEnvTransportOverrides(): TransportOverrides {
	return {
		...(process.env.PI_ROAM_EMBASSY_ACP_CMD ? { acpCommand: process.env.PI_ROAM_EMBASSY_ACP_CMD } : {}),
		...(process.env.PI_ROAM_EMBASSY_ACP_ARGS
			? { acpLeadingArgs: JSON.parse(process.env.PI_ROAM_EMBASSY_ACP_ARGS) as string[] }
			: {}),
		...(process.env.PI_ROAM_EMBASSY_AGENTS_CMD ? { agentsCommand: process.env.PI_ROAM_EMBASSY_AGENTS_CMD } : {}),
		...(process.env.PI_ROAM_EMBASSY_AGENTS_ARGS
			? { agentsLeadingArgs: JSON.parse(process.env.PI_ROAM_EMBASSY_AGENTS_ARGS) as string[] }
			: {}),
		...(process.env.PI_ROAM_EMBASSY_TMUX_SOCKET ? { tmuxSocket: process.env.PI_ROAM_EMBASSY_TMUX_SOCKET } : {}),
		...(process.env.PI_ROAM_EMBASSY_TMUX_CMD ? { tmuxCommand: process.env.PI_ROAM_EMBASSY_TMUX_CMD } : {}),
		...(process.env.PI_ROAM_EMBASSY_PROMOTE_MS
			? { idleRacePromoteMs: Number(process.env.PI_ROAM_EMBASSY_PROMOTE_MS) }
			: {}),
		...(process.env.PI_ROAM_EMBASSY_SUPERVISOR
			? { supervisor: JSON.parse(process.env.PI_ROAM_EMBASSY_SUPERVISOR) as SupervisorLimits }
			: {}),
	};
}

/** Coordinates `AcpTransport`, `TmuxTransport`, circuit breaker latching, idle-race promotion, and `@Gemini` routing. */
class EmbassyCoordinator {
	readonly #embassyDir: string;
	readonly #store: Reference<typeof EmbassyStore>;
	readonly #acp: AcpTransport;
	readonly #tmux: TmuxTransport;
	readonly #agentsCommand?: string;
	readonly #agentsLeadingArgs?: readonly string[];
	readonly #promoteMs: number;
	/** Commit keys currently being routed so parallel duplicate observations drop immediately before any `await`. */
	readonly #inFlightCommits = new Set<string>();
	/** Per-session mention serialization chains so quick mentions never race to spawn multiple conversations. */
	readonly #mentionQueues = new Map<SessionId, Promise<void>>();
	readonly #idleRaceTimers = new Set<NodeJS.Timeout>();
	/** Conversations a prompt is being handed to; a second one meanwhile would open a second agy or mix the two up. */
	readonly #prompting = new Set<string>();
	readonly #supervisor: RunSupervisor;
	readonly #runtime: () => ServerRuntime;
	#stopped = false;

	constructor(
		embassyDir: string,
		store: Reference<typeof EmbassyStore>,
		runtime: () => ServerRuntime,
		overrides: TransportOverrides = {},
	) {
		this.#embassyDir = embassyDir;
		this.#store = store;
		this.#runtime = runtime;
		this.#agentsCommand = overrides.agentsCommand;
		this.#agentsLeadingArgs = overrides.agentsLeadingArgs;
		this.#promoteMs = overrides.idleRacePromoteMs ?? IDLE_RACE_PROMOTE_MS;

		this.#acp = new AcpTransport({
			command: overrides.acpCommand,
			leadingArgs: overrides.acpLeadingArgs,
			dangerouslySkipPermissions: true,
			onRefusal: async (reason) => {
				// One-strike latch: persist immediately so restarts never re-enable ACP after a refusal.
				const ctx = withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT);
				await this.#store.tripCircuit({ reason }, ctx);
				reportError(
					`agy-embassy: ONE-STRIKE CIRCUIT BREAKER TRIPPED — ACP latched off permanently; future turns will use TmuxTransport. Reason: ${reason}`,
					new Error(reason),
					ctx,
				);
			},
			onWorkerLost: (cid) => recordRest(embassyDir, cid),
			onError: (cid, error) => {
				reportError(`agy-embassy: ACP background turn failed for ${cid}`, error, BACKGROUND_CONTEXT);
			},
		});

		this.#tmux = new TmuxTransport({
			embassyDir,
			socketName: overrides.tmuxSocket,
			command: overrides.tmuxCommand,
			dangerouslySkipPermissions: true,
		});

		const hosts: RunHosts = {
			observe: (cid, host) => this.#observe(cid, host),
			hasWorker: (cid) => this.#acp.worker(cid) !== undefined,
			failureOf: (cid) => this.#acp.failureOf(cid),
			stop: async (cid, why) => {
				if (await this.#acp.close(cid, why)) return "worker";
				return (await this.#tmux.close(cid)) ? "window" : "nothing";
			},
		};
		this.#supervisor = new RunSupervisor({ runtime, store, embassyDir, hosts, limits: overrides.supervisor });
		this.#supervisor.start();
	}

	/** What `conversationId` is doing. Our own worker knows best; a run hosted by one (`host`) ends with it. */
	#observe(conversationId: string, host?: AgyRun["host"]): { activity: AgyActivity; lastSignAt: number } {
		if (this.#tmux.isOpening(conversationId)) return { activity: "turn", lastSignAt: Date.now() };
		const worker = this.#acp.worker(conversationId);
		if (this.#acp.isBusy(conversationId)) {
			const hook = readHookSession(this.#embassyDir, conversationId);
			const lastSignAt = Math.max(worker?.lastOutputAt ?? Date.now(), hook?.updatedAt ?? 0);
			// The hook reports the end of a turn before agy answers the prompt; an older record is about an older turn.
			if (hook === null || worker === undefined || hook.updatedAt < worker.promptedAt || hook.status === "active") {
				return { activity: "turn", lastSignAt };
			}
			return { activity: hook.status === "background" ? "background" : "rest", lastSignAt };
		}
		if (host === "acp") return { activity: "rest", lastSignAt: worker?.lastOutputAt ?? 0 };
		return observeAgyConversation(conversationId, this.#embassyDir);
	}

	/**
	 * Reserves `conversationId` for a prompt if it takes one right now: at rest with its last outcome settled, or only
	 * waiting for a background task in an agy of ours. The first keeps turns apart: an outcome never meets the watch or
	 * the run of a later prompt. In the second no hook runs, so a message in the inbox would wait as long as the task.
	 */
	async #beginPrompt(conversationId: string): Promise<boolean> {
		if (this.#prompting.has(conversationId)) return false;
		this.#prompting.add(conversationId);
		const { activity } = this.#observe(conversationId);
		const ours = this.#acp.isBusy(conversationId);
		let takes = activity === "background" && (ours || this.#tmux.hasWindow(conversationId));
		if (activity === "rest" && !ours) {
			const open = await this.#store.openRuns({}, BACKGROUND_CONTEXT);
			takes = !open.some((run) => run.agyConversationId === conversationId);
		}
		if (!takes) this.#prompting.delete(conversationId);
		return takes;
	}

	/** What a caller must know about waking `session`: it won't get Gemini's text without giving it access. */
	async #accessWarning(session: SessionId): Promise<{ warning?: string }> {
		const gemini = await this.#store.geminiPerson({}, BACKGROUND_CONTEXT);
		if (gemini === null) {
			return {
				warning:
					"Not known yet whether Gemini has send access to this session (it hasn't reported to Pi Roam before). Without it you are woken by a notice, and read the answer with janbam__agyembassy__read.",
			};
		}
		const ctx = withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT);
		if (await this.#runtime().host.root((root) => hasSessionTick(session, gemini, "send", root), ctx)) return {};
		return {
			warning:
				"Gemini has no send access to this session (is it Private?). You are still woken, but by a notice without its answer; read that with janbam__agyembassy__read.",
		};
	}

	/** Explains when a watch is currently blocked by the `TURNS_MAX` anti-loop cap. */
	#capWarning(turns: number): string | undefined {
		if (turns < TURNS_MAX) return undefined;
		return (
			`Anti-loop cap reached (${turns}/${TURNS_MAX} consecutive automated deliveries for this conversation): ` +
			"ordinary answer wake-ups are paused until a human mentions @Gemini in this session. Use janbam__agyembassy__read to check replies."
		);
	}

	/** Combines independent caller warnings (access and anti-loop cap) into one optional `warning` field. */
	#combineWarnings(...warnings: ReadonlyArray<string | undefined>): { warning?: string } {
		const present = warnings.filter((w): w is string => w !== undefined && w.length > 0);
		return present.length === 0 ? {} : { warning: present.join("\n") };
	}

	/** Watches a conversation for `session`, saying at once if answers are withheld or blocked by the anti-loop cap. */
	async watch(args: { conversationId: string } & RunWatch, ctx: Ctx<PiRoamPrincipal>) {
		const { conversationId: agyConversationId, ...watch } = args;
		const entry = await this.#store.watch({ agyConversationId, ...watch }, ctx);
		const access = await this.#accessWarning(args.roamSession);
		const capped = entry.turns >= TURNS_MAX;
		return {
			...entry,
			capped,
			turnsMax: TURNS_MAX,
			...this.#combineWarnings(access.warning, this.#capWarning(entry.turns)),
		};
	}

	/** Picks the active transport (`AcpTransport` or `TmuxTransport`) according to the persistent circuit state and in-memory trip flag. */
	async activeTransport(ctx: Context): Promise<AgyTransport> {
		if (this.#acp.tripped) return this.#tmux;
		const circuit = await this.#store.getCircuit({}, ctx);
		return resolveActiveTransport(circuit) === "acp" ? this.#acp : this.#tmux;
	}

	/** Clears both the persistent circuit breaker latch and `AcpTransport`'s in-memory trip flag (owner action only). */
	async resetCircuit(ctx: Ctx<PiRoamPrincipal>) {
		const next = await this.#store.resetCircuit({}, ctx);
		this.#acp.reset();
		return next;
	}

	/** Lists custom Antigravity agents available in `cwd` (via `agy agents` + read-only frontmatter enrichment). */
	async agents(args: { cwd?: string } = {}) {
		return listAgyAgents({
			cwd: args.cwd,
			command: this.#agentsCommand,
			leadingArgs: this.#agentsLeadingArgs,
		});
	}

	/**
	 * Spawns a new persistent AGY conversation and optionally registers a watch + reply route for `roamSession`.
	 * Custom `--agent` spawns always route through `TmuxTransport` so `agy acp` stays strictly free of `--agent`.
	 */
	async spawn(
		args: {
			prompt: string;
			cwd?: string;
			agent?: string;
			roamSession?: SessionId;
			conversation?: ConversationKey;
			watch?: OptionalWatchMode;
		},
		ctx: Ctx<PiRoamPrincipal>,
	) {
		const cwd = args.cwd?.trim() || homedir();
		let transport: AgyTransport;
		if (args.agent !== undefined) {
			// Verify the requested custom agent exists in `cwd` before launching a tmux window that would exit immediately.
			const available = await this.agents({ cwd });
			if (!available.some((item) => item.name === args.agent)) {
				const names = available.map((item) => item.name);
				throw invalid(
					"args",
					`agy-embassy: unknown AGY agent "${args.agent}" in ${cwd} (available: ${names.length > 0 ? names.join(", ") : "none"})`,
				);
			}
			// Safety policy (Option A): route `--agent` exclusively via interactive tmux, never `agy acp --agent`.
			transport = this.#tmux;
		} else {
			transport = await this.activeTransport(ctx);
		}

		const startedAt = epochNow();
		if (this.#stopped) throw new Error("agy-embassy: coordinator is shutting down");
		ctx.abortSignal?.throwIfAborted();
		const res = await transport.spawn({
			cwd,
			prompt: args.prompt,
			...(args.agent === undefined ? {} : { agent: args.agent }),
		});

		// Once `transport.spawn` resolves, AGY accepted the prompt; finish store bookkeeping under coordinator ownership
		// so caller cancellation after dispatch cannot drop route, run, or dedupe state.
		const postCtx = this.#postDispatchCtx();
		if (args.agent !== undefined) {
			await this.#store.recordConversationAgent(
				{ agyConversationId: res.conversationId, agent: args.agent },
				postCtx,
			);
		} else if (args.roamSession !== undefined) {
			// Custom one-off agents (e.g. code-reviewer) must never hijack the session's default `@Gemini` mention route.
			await this.#store.recordRoute(
				{ roamSession: args.roamSession, agyConversationId: res.conversationId },
				postCtx,
			);
		}
		// Watch and run in one step: a turn that ended before it is found and reported by the supervisor. A run also
		// without a watch: its limits keep a hung task from holding its worker's memory.
		const watch = runWatchOf(args);
		await this.#store.openRun(
			{ agyConversationId: res.conversationId, host: hostOf(transport.kind), startedAt, watches: watch && [watch] },
			postCtx,
		);

		return {
			conversationId: res.conversationId,
			transport: transport.kind,
			status: res.status,
			watched: watch !== undefined,
			...(args.agent === undefined ? {} : { agent: args.agent }),
			...(watch === undefined ? {} : await this.#accessWarning(watch.roamSession)),
		};
	}

	/**
	 * Sends a message into an existing AGY conversation:
	 * - Registers the watch in one step with the prompt's run or the queued message, so no outcome can get in between.
	 * - Enqueues into the hook inbox when busy (with an idle-race guard that promotes unclaimed items to resume).
	 * - Resumes directly through the active transport when idle.
	 */
	async send(
		args: {
			conversationId: string;
			text: string;
			mode?: InboxMode;
			cwd?: string;
			roamSession?: SessionId;
			fromName: string;
			conversation?: ConversationKey;
			watch?: OptionalWatchMode;
		},
		ctx: Ctx<PiRoamPrincipal>,
	) {
		const { conversationId } = args;
		const recordedAgent = await this.#store.agentOf({ agyConversationId: conversationId }, ctx);
		const watch = runWatchOf(args);
		let told: {
			watched: boolean;
			watchCapped?: boolean;
			watchTurns?: number;
			watchTurnsMax?: number;
			warning?: string;
		} = { watched: false };
		if (watch !== undefined) {
			const [access, turns] = await Promise.all([
				this.#accessWarning(watch.roamSession),
				this.#store.pairTurnsOf({ agyConversationId: conversationId, roamSession: watch.roamSession }, ctx),
			]);
			const watchCapped = turns >= TURNS_MAX;
			told = {
				watched: true,
				...(watchCapped ? { watchCapped: true, watchTurns: turns, watchTurnsMax: TURNS_MAX } : {}),
				...this.#combineWarnings(access.warning, this.#capWarning(turns)),
			};
		}
		if (this.#stopped) throw new Error("agy-embassy: coordinator is shutting down");
		ctx.abortSignal?.throwIfAborted();
		const cwd = this.#resolveResumeCwd(conversationId, args.cwd);
		const recordRouteIfDefault = async () => {
			// Subsequent sends to custom one-off agents must not hijack the session's default `@Gemini` mention route.
			if (args.roamSession !== undefined && recordedAgent === null) {
				await this.#store.recordRoute(
					{ roamSession: args.roamSession, agyConversationId: conversationId },
					this.#postDispatchCtx(),
				);
			}
		};

		if (await this.#beginPrompt(conversationId)) {
			try {
				const transport = await this.#resumeConversation({ conversationId, cwd, prompt: args.text, watch }, ctx);
				await recordRouteIfDefault();
				return { conversationId, delivery: "resumed" as const, transport, ...told };
			} finally {
				this.#prompting.delete(conversationId);
			}
		}

		const queued = await this.#store.enqueueInbox(
			{
				agyConversationId: conversationId,
				...(args.roamSession === undefined ? {} : { fromSession: args.roamSession }),
				fromName: args.fromName,
				text: args.text,
				mode: args.mode ?? "steer",
				...(watch === undefined ? {} : { watch }),
			},
			ctx,
		);
		await recordRouteIfDefault();
		// Until a turn's hook takes the message, it may become a prompt of its own.
		this.#promoteUnclaimed({ conversationId, messageId: queued.id, cwd, watch });
		return {
			conversationId,
			delivery: "queued_mid_turn" as const,
			transport: "hook_inbox" as const,
			...told,
			messageId: queued.id,
		};
	}

	/** Routes an `@Gemini` mention committed in an active Pi Roam session to its linked AGY conversation (or spawns one). */
	async routeMention(
		args: {
			session: SessionId;
			conversation: ConversationKey;
			entryId: number;
			kind: "chat" | "input" | "assistant";
			authorName: string;
			authorPerson?: PersonId;
			authorIsPerson: boolean;
			text: string;
			cwd?: string;
		},
		ctx: Ctx<PiRoamPrincipal>,
	): Promise<{ routed: boolean; conversationId?: string }> {
		// Stop new mention work immediately once shutdown begins or caller already cancelled before dispatch.
		if (this.#stopped || ctx.abortSignal?.aborted) {
			return { routed: false };
		}
		// Never bounce Gemini's own messages, Embassy notices, or non-deliberate/code/quoted mentions into AGY.
		if (args.authorName.trim().toLowerCase() === "gemini" || args.text.startsWith(WAKE_PREFIX)) {
			return { routed: false };
		}
		if (!hasGeminiMention(args.text, args.authorIsPerson ? "human" : "agent")) {
			return { routed: false };
		}

		// Claim the commit key synchronously before any await so parallel duplicate observations route at most once.
		const dedupeKey = `${args.session}:${args.conversation}:${args.entryId}`;
		if (this.#inFlightCommits.has(dedupeKey)) return { routed: false };
		this.#inFlightCommits.add(dedupeKey);

		try {
			// Check stable Gemini provenance (known PersonId or authenticated MCP `roam_send` echo) before queueing work.
			if (args.authorPerson !== undefined) {
				const gemini = await this.#store.geminiPerson({}, ctx);
				if (gemini !== null && args.authorPerson === gemini) {
					return { routed: false };
				}
				if (
					await this.#store.consumeMcpSend(
						{ roamSession: args.session, person: args.authorPerson, text: args.text },
						ctx,
					)
				) {
					return { routed: false };
				}
			}

			return await this.#serializeSessionMention(args.session, async () => {
				// Re-check shutdown and caller cancellation after waiting in the per-session queue, before any dispatch.
				if (this.#stopped || ctx.abortSignal?.aborted) {
					return { routed: false };
				}
				if (await this.#store.hasRoutedCommit({ key: dedupeKey }, ctx)) {
					return { routed: false };
				}

				const prompt = `[Mentioned as @Gemini in Pi Roam session ${args.session} (${args.kind}) by ${args.authorName}]:\n${args.text}`;
				const existing = await this.#store.routeOf({ roamSession: args.session }, ctx);
				if (this.#stopped || ctx.abortSignal?.aborted) {
					return { routed: false };
				}

				// A human addressing @Gemini resets the consecutive automated turn cap for this session.
				if (args.authorIsPerson) {
					await this.#store.resetPairTurns({ roamSession: args.session }, ctx);
				}

				let conversationId: string;
				if (existing !== null) {
					await this.send(
						{
							conversationId: existing.agyConversationId,
							text: prompt,
							mode: "steer",
							cwd: args.cwd,
							roamSession: args.session,
							fromName: args.authorName,
							conversation: args.conversation,
							watch: "once",
						},
						ctx,
					);
					conversationId = existing.agyConversationId;
				} else {
					const spawned = await this.spawn(
						{
							prompt,
							cwd: args.cwd,
							roamSession: args.session,
							conversation: args.conversation,
							watch: "once",
						},
						ctx,
					);
					conversationId = spawned.conversationId;
				}

				// Prompt was accepted; record dedupe under coordinator-owned context so late caller cancellation can't drop it.
				await this.#store.recordRoutedCommit({ key: dedupeKey }, this.#postDispatchCtx());
				return { routed: true, conversationId };
			});
		} finally {
			this.#inFlightCommits.delete(dedupeKey);
		}
	}

	/** Coordinator-owned context for post-dispatch store commits that must survive caller cancellation. */
	#postDispatchCtx(): Context {
		return withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT);
	}

	/** Serializes mention routing per Pi Roam session without blocking other sessions or poisoning the queue on errors. */
	#serializeSessionMention<T>(session: SessionId, task: () => Promise<T>): Promise<T> {
		const prev = this.#mentionQueues.get(session) ?? Promise.resolve();
		const next = prev.then(task, task);
		const tail = next.then(
			() => {},
			() => {},
		);
		this.#mentionQueues.set(session, tail);
		void tail.finally(() => {
			if (this.#mentionQueues.get(session) === tail) this.#mentionQueues.delete(session);
		});
		return next;
	}

	/** Closes any warm ACP/tmux process for `conversationId` to release ~500 MiB RAM immediately (history stays on disk). */
	async close(
		args: { conversationId: string; roamSession?: SessionId; unwatch?: boolean },
		ctx: Ctx<PiRoamPrincipal>,
	): Promise<{ conversationId: string; closed: boolean; unwatched: number }> {
		// Only an ACP worker's work ends with its process; what a tmux window shows goes on in agy's shared server.
		const interrupted = this.#acp.isBusy(args.conversationId);
		const [acpClosed, tmuxClosed] = await Promise.all([
			this.#acp.close(args.conversationId),
			this.#tmux.close(args.conversationId),
		]);
		// Others who watch would wait for nothing now, so tell them before their watches go. The caller
		// knows; a watch it keeps is for the next turn.
		if (interrupted) {
			await this.#supervisor.settle(
				args.conversationId,
				{
					reason:
						args.roamSession === undefined
							? "its agy worker was closed"
							: `Pi Roam session ${args.roamSession} closed its agy worker`,
				},
				args.roamSession,
			);
		}
		let unwatched = 0;
		if (args.unwatch !== false) {
			unwatched = await this.#store.unwatch(
				{
					agyConversationId: args.conversationId,
					...(args.roamSession === undefined ? {} : { roamSession: args.roamSession }),
				},
				ctx,
			);
		}
		// Closing a conversation clears its `@Gemini` mention routes without erasing history or blocking explicit resume.
		await this.#store.clearRoutesForConversation({ agyConversationId: args.conversationId }, ctx);
		return {
			conversationId: args.conversationId,
			closed: acpClosed || tmuxClosed,
			unwatched,
		};
	}

	/** Returns live operational status: active transport, circuit state, busy/warm AGY conversations, watches, route count. */
	async status(ctx: Ctx<PiRoamPrincipal>) {
		const [circuit, watches, routeCount] = await Promise.all([
			this.#store.getCircuit({}, ctx),
			this.#store.listWatches({}, ctx),
			this.#store.routeCount({}, ctx),
		]);
		const busy = [...new Set([...this.#acp.busyConversations(), ...this.#tmux.busyConversations()])];
		const warm = [...new Set([...this.#acp.warmConversations(), ...this.#tmux.warmConversations()])];
		return {
			activeTransport: resolveActiveTransport(circuit),
			circuit,
			busyConversations: busy,
			warmConversations: warm,
			watches,
			routeCount,
		};
	}

	/** Shuts down both transports and cancels all pending idle-race timers cleanly when the server facet unloads. */
	async shutdown(): Promise<void> {
		this.#stopped = true;
		this.#supervisor.shutdown();
		for (const timer of this.#idleRaceTimers) clearTimeout(timer);
		this.#idleRaceTimers.clear();
		await Promise.all([this.#acp.shutdown(), this.#tmux.shutdown()]);
	}

	/** Resolves the resume `cwd`: explicit caller `cwd`, then the conversation's recorded hook `cwd`, then `homedir()`. */
	#resolveResumeCwd(conversationId: string, explicitCwd?: string): string {
		const trimmed = explicitCwd?.trim();
		if (trimmed) return trimmed;
		const recordedCwd = readHookSession(this.#embassyDir, conversationId)?.cwd?.trim();
		if (recordedCwd && existsSync(recordedCwd) && statSync(recordedCwd).isDirectory()) {
			return recordedCwd;
		}
		return homedir();
	}

	/** Resumes an idle conversation, keeping `--agent` conversations strictly on `TmuxTransport` across cold resumes. */
	async #resumeConversation(
		args: { conversationId: string; cwd: string; prompt: string; watch: RunWatch | undefined },
		ctx: Context,
	): Promise<"acp" | "tmux"> {
		const recordedAgent = await this.#store.agentOf({ agyConversationId: args.conversationId }, ctx);
		let transport: AgyTransport;
		if (recordedAgent !== null) transport = this.#tmux;
		// A worker or window that waits for a background task gets the prompt itself; a second agy would cancel the task.
		else if (this.#acp.isBusy(args.conversationId)) transport = this.#acp;
		else if (this.#observe(args.conversationId).activity === "background") transport = this.#tmux;
		else transport = await this.activeTransport(ctx);

		// Open the run first so an answer that comes at once settles it.
		if (this.#stopped) throw new Error("agy-embassy: coordinator is shutting down");
		ctx.abortSignal?.throwIfAborted();
		const { conversationId: agyConversationId, watch } = args;
		/** The caller's watch for whichever turn comes next, as opposed to one that waits with a queued message. */
		const ownWatch = async (context: Context) =>
			(await this.#store.listWatches({ agyConversationId }, context)).find(
				(one) => one.message === undefined && one.roamSession === watch?.roamSession,
			);
		const before = await ownWatch(ctx);
		const run = await this.#store.openRun(
			{ agyConversationId, host: hostOf(transport.kind), watches: watch && [watch] },
			ctx,
		);
		try {
			await transport.resume({
				conversationId: args.conversationId,
				cwd: args.cwd,
				prompt: args.prompt,
				...(recordedAgent === null ? {} : { agent: recordedAgent }),
			});
		} catch (error) {
			// The caller learns it from this error; a watch made for this prompt has nothing left to wait for.
			await this.#store.closeRun({ runId: run.id }, BACKGROUND_CONTEXT);
			const made = before === undefined ? await ownWatch(BACKGROUND_CONTEXT) : undefined;
			if (made !== undefined) await this.#store.dropWatch({ watchId: made.id }, BACKGROUND_CONTEXT);
			throw error;
		}
		return transport.kind;
	}

	/**
	 * Sends a queued inbox message as a prompt of its own once the conversation takes one, unless a hook picks it up
	 * first. Looks again until either happens: the turn it was meant for may end without another hook event.
	 */
	#promoteUnclaimed(args: {
		conversationId: string;
		messageId: string;
		cwd: string;
		watch: RunWatch | undefined;
	}): void {
		const { conversationId, messageId, cwd, watch } = args;
		/** Tries once; `false` while the message still has to wait. */
		const attempt = async (): Promise<boolean> => {
			const bgCtx = withAbortSignal(AbortSignal.timeout(60_000), BACKGROUND_CONTEXT);
			if (!(await this.#beginPrompt(conversationId))) {
				const inbox = await this.#store.readInbox({ agyConversationId: conversationId }, bgCtx);
				return !inbox.some((message) => message.id === messageId);
			}
			try {
				const claimed = await this.#store.claimInboxItem(
					{ agyConversationId: conversationId, messageId, promote: true },
					bgCtx,
				);
				if (claimed === null) return true;
				const prompt = `[Pi Roam message from ${claimed.fromName}]:\n${claimed.text}`;
				await this.#resumeConversation({ conversationId, cwd, prompt, watch }, bgCtx);
			} catch (error) {
				// Nobody waits for this call any more, so the watches must hear that the message is lost.
				await this.#store.openRun(
					{ agyConversationId: conversationId, host: "shared", watches: watch && [watch] },
					BACKGROUND_CONTEXT,
				);
				await this.#supervisor.settle(conversationId, {
					reason: "a queued message could not be handed to agy",
					// May quote agy's screen.
					detail: String(error),
				});
			} finally {
				this.#prompting.delete(conversationId);
			}
			return true;
		};
		const schedule = () => {
			const timer = setTimeout(() => {
				this.#idleRaceTimers.delete(timer);
				if (this.#stopped) return;
				attempt().then(
					(finished) => {
						if (!finished && !this.#stopped) schedule();
					},
					(error) => {
						if (!this.#stopped) reportError("agy-embassy: idle-race promotion failed", error, BACKGROUND_CONTEXT);
					},
				);
			}, this.#promoteMs);
			timer.unref();
			this.#idleRaceTimers.add(timer);
		};
		schedule();
	}
}

/** The watch a caller's prompt asks for, if any: `once` unless it says otherwise. */
function runWatchOf(args: {
	roamSession?: SessionId;
	conversation?: ConversationKey;
	watch?: OptionalWatchMode;
}): RunWatch | undefined {
	const mode = args.watch ?? "once";
	if (args.roamSession === undefined || mode === "none") return undefined;
	return {
		roamSession: args.roamSession,
		...(args.conversation === undefined ? {} : { conversation: args.conversation }),
		mode,
	};
}

/** Where a transport's work runs, as far as its end is concerned (see `AgyRun`). */
function hostOf(transport: AgyTransport["kind"]): AgyRun["host"] {
	return transport === "acp" ? "acp" : "shared";
}

/** Serves `EmbassyPeers` and `EmbassyFeed` on `host`, owning one facet-scoped `EmbassyCoordinator` with clean shutdown. */
export function serveEmbassyManager(host: FacetHost<PiRoamPrincipal>): void {
	let shared: EmbassyCoordinator | undefined;

	// Own EmbassyCoordinator and its EmbassyStore reference at facet lifetime so short-lived tool calls never release it.
	contribute(host, embassyPlugin.id("manager-lifecycle"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const store = self.get(EmbassyStore, {});
		self.open(
			async () => {
				shared = new EmbassyCoordinator(
					resolveEmbassyDir(runtime.value.dataDir),
					store,
					() => runtime.value,
					readEnvTransportOverrides(),
				);
				return shared;
			},
			async (coord) => {
				if (shared === coord) shared = undefined;
				await coord.shutdown();
			},
		);
	});

	const requireCoordinator = (): EmbassyCoordinator => {
		if (!shared) throw new Error("agy-embassy: coordinator is not live");
		return shared;
	};

	host.serve(
		EmbassyPeers,
		(_params, _principal, { session, isOwner }, self) => {
			const runtime = self.registry(ServerRuntime);
			const store = self.get(EmbassyStore, {});
			const embassyDir = () => resolveEmbassyDir(runtime.value.dataDir);

			return {
				list: async (args) => listAgyConversations(args, embassyDir()),
				agents: async (args) => requireCoordinator().agents(args),
				search: async (args) => searchAgyConversations(args),
				read: async (args) => readAgyConversation(args),
				spawn: (args, ctx) =>
					requireCoordinator().spawn(
						{
							prompt: args.prompt,
							cwd: args.cwd,
							agent: args.agent,
							roamSession: session,
							conversation: args.conversation,
							watch: args.watch,
						},
						ctx,
					),
				send: (args, ctx) =>
					requireCoordinator().send(
						{
							conversationId: args.conversationId,
							text: args.text,
							mode: args.mode,
							cwd: args.cwd,
							roamSession: session,
							fromName: session ? `Pi Roam session ${session}` : "Pi Roam owner",
							conversation: args.conversation,
							watch: args.watch,
						},
						ctx,
					),
				watch: async (args, ctx) => {
					if (session === undefined) {
						throw forbidden("agy-embassy: watch requires a calling Pi Roam session");
					}
					return requireCoordinator().watch(
						{
							conversationId: args.conversationId,
							roamSession: session,
							...(args.conversation === undefined ? {} : { conversation: args.conversation }),
							mode: args.mode ?? "once",
						},
						ctx,
					);
				},
				unwatch: (args, ctx) =>
					store.unwatch(
						{
							agyConversationId: args.conversationId,
							...(session === undefined ? {} : { roamSession: session }),
						},
						ctx,
					),
				close: (args, ctx) =>
					requireCoordinator().close(
						{
							conversationId: args.conversationId,
							roamSession: session,
							unwatch: args.unwatch,
						},
						ctx,
					),
				status: (_args, ctx) => requireCoordinator().status(ctx),
				setTransport: async ({ override }, ctx) => {
					if (!isOwner) throw forbidden("agy-embassy: only the Pi owner may change transport override");
					return store.setTransportOverride({ override }, ctx);
				},
				resetCircuit: async (_args, ctx) => {
					if (!isOwner) throw forbidden("agy-embassy: only the Pi owner may reset the ACP circuit breaker");
					return requireCoordinator().resetCircuit(ctx);
				},
			};
		},
		{ admit: workersAndOwners },
	);

	host.serve(
		EmbassyFeed,
		(_params, _principal, { session }) => {
			return {
				committed: (args, ctx) => requireCoordinator().routeMention({ ...args, session }, ctx),
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "worker"
						? allow({ session: principal.session })
						: deny("agy-embassy: only a session worker reports commits"),
				),
		},
	);
}

/** Admits session workers (carrying their `session`) and the Pi's owners (`isOwner: true`). */
function workersAndOwners(params: unknown, principal: PiRoamPrincipal, self: AdmitSelf) {
	if (principal.kind === "worker") return constant(allow({ session: principal.session, isOwner: false }));
	const ownerAdmit = admitOwner(params, principal, self);
	return self.derive([ownerAdmit], ([admitted]) =>
		admitted.kind === "allow" ? allow({ isOwner: true }) : denied(admitted.reason),
	);
}

/** Builds a deny admission preserving the original reason. */
function denied(reason: string) {
	return deny(reason);
}
