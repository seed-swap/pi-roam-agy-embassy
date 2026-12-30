// Every watch gets one outcome: the final answer, or a notice that says why none came. The mock agy replays what
// agy 1.6.4 was recorded doing around background tasks and runs the real hook script, so the way from the hook through
// the callback, the store and the supervisor to the watching session is the real one.

import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	epochNow,
	type Role,
	type SessionId,
	sessionOf,
	until,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner,
	type PagePerson,
	person,
	TEST_MODEL_PROVIDER,
	type TestServer,
	type TestThings,
	testModelProvider,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { AcpTransport } from "../acp-transport.ts";
import { PendingTaskLogCache, statKnownTaskLog } from "../agy-discovery.ts";
import { EmbassyPeers, EmbassyStore, TURNS_MAX } from "../contract.ts";
import { deliverToWatches, EMBASSY_AUTHOR } from "../delivery.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const MOCK_ACP = join(ROOT, "test", "mock-agy-acp.mjs");

/** Quick limits; the quiet limit stays far above what the other tests' tasks take. */
const LIMITS = { sweepMs: 50, restGraceMs: 400, quietLimitMs: 60_000 };

let t: TestServer;
let store: TestThings;
let jan: PagePerson;
let gemini: PagePerson;
let token: string;
let janToken: string;
let dir: string;
let env: Record<string, string>;

beforeEach(async () => {
	chmodSync(MOCK_ACP, 0o755);
	dir = mkdtempSync(join(tmpdir(), "pi-roam-embassy-outcomes-"));
	mkdirSync(join(dir, "embassy", "sessions"), { recursive: true, mode: 0o700 });
	mkdirSync(join(dir, "agy-home"), { recursive: true });
	env = {
		PI_ROAM_EMBASSY_DIR: join(dir, "embassy"),
		PI_ROAM_EMBASSY_CONFIG: join(dir, "no-config.json"),
		PI_ROAM_AGY_HOME: join(dir, "agy-home"),
		PI_ROAM_EMBASSY_ACP_CMD: process.execPath,
		PI_ROAM_EMBASSY_ACP_ARGS: JSON.stringify([MOCK_ACP]),
		PI_ROAM_EMBASSY_PROMOTE_MS: "150",
		PI_ROAM_EMBASSY_SUPERVISOR: JSON.stringify(LIMITS),
		MOCK_ACP_LOG: join(dir, "acp.jsonl"),
	};
});

afterEach(async () => {
	try {
		await t?.close(context);
		t = undefined as never;
	} finally {
		for (const key of [...Object.keys(env), "PI_ROAM_EMBASSY_URL", "PI_ROAM_EMBASSY_TOKEN"]) delete process.env[key];
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * Starts Pi Roam with the embassy, reachable by the mock agy's hooks unless `callback` is off. Gemini has
 * reported before, so the embassy knows who it is, unless `known` is off.
 */
async function start(
	options: { limits?: Partial<typeof LIMITS>; callback?: boolean; known?: boolean } = {},
): Promise<void> {
	Object.assign(process.env, env);
	process.env.PI_ROAM_EMBASSY_SUPERVISOR = JSON.stringify({ ...LIMITS, ...options.limits });
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	store = await thingsStore(t.host, context);
	jan = await owner(t, context);
	gemini = await person(t, { name: "Gemini" }, context);
	token = await signIn(gemini, "Gemini");
	janToken = await signIn(jan, "Jan");
	process.env.PI_ROAM_EMBASSY_TOKEN = token;
	if (options.known !== false) {
		await reportAnswer("conv-earlier", 1, "An earlier answer");
	}
	process.env.PI_ROAM_EMBASSY_URL = options.callback === false ? "http://127.0.0.1:9" : `http://127.0.0.1:${t.port}`;
}

/** Signs `who` in and returns the token. */
async function signIn(who: PagePerson, name: string): Promise<string> {
	const { person: id } = who;
	const input = { person: id, name, provider: "test", subject: id, label: "embassy", kind: "device" } as const;
	return (await t.host.root(async (ctx) => (await ctx.get(SignIns, {})).issue(input, ctx), context)).token;
}

/** Gives Gemini `role` with the agent of `session`. */
async function setGeminiRole(session: SessionId, role: Role): Promise<void> {
	const agent = (await store.placesIn(session, context)).find(({ kind }) => kind === AgentKind.name);
	const by = { kind: "person", person: jan.person } as const;
	const party = { kind: "person", person: gemini.person } as const;
	await store.setRole({ workspace: session, thing: agent!.thing, party, role, source: by, by }, context);
}

/** Makes a session that Gemini may write to, or a Private one it has no access to. */
async function makeSession(name: string, access: "open" | "private" = "open"): Promise<SessionId> {
	const provider = await testModelProvider(
		t,
		{ workspace: store.pi, by: jan, script: ["Noted.", "Noted.", "Noted."], name: `Faux ${name}` },
		context,
	);
	const by = { kind: "person", person: jan.person } as const;
	const session = await t.host.root(async (ctx) => {
		const input = {
			shared: access === "open",
			model: { provider, model: ids.model("faux-1"), thinking: "off" },
		} as const;
		const things = await ctx.get(Things, {});
		return sessionOf(
			(await makeWorkspace(things, SessionWorkspace, { workspace: store.pi, name, input, by }, ctx)).workspace,
		);
	}, context);
	const agent = (await store.placesIn(session, context)).find(({ kind }) => kind === AgentKind.name);
	assert.ok(agent);
	await until(
		store.madePending,
		(rows) => rows.every(({ thing }) => thing !== agent.thing),
		within("session made", context),
	);
	if (access === "private") return session;
	await setGeminiRole(session, "participant");
	return session;
}

/** Calls the embassy as `session`'s worker does. */
async function peersOf(session: SessionId) {
	const client = await t.client({ kind: "worker", session }, context);
	return { peers: await client.get(EmbassyPeers, {}, context), close: () => client.close(context) };
}

/** Reads the embassy's messages that `session` was sent, oldest first. */
async function outcomesIn(session: SessionId): Promise<string[]> {
	const response = await fetch(`http://127.0.0.1:${t.port}/embassy/mcp`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${janToken}` },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "roam_read", arguments: { session, limit: 50 } },
		}),
	});
	const { result } = (await response.json()) as { result: { content: Array<{ text: string }> } };
	const { messages } = JSON.parse(result.content[0]!.text) as { messages: Array<{ role: string; text: string }> };
	return messages.filter((m) => m.role === "user" && m.text.includes("[Antigravity / Gemini")).map((m) => m.text);
}

/** Waits for `check` to hold, failing with `what` after a while. */
async function eventually(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 25_000;
	while (!(await check())) {
		if (Date.now() > deadline) assert.fail(`${what} didn't happen`);
		await pause(100);
	}
}

/** Waits `ms`. */
function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits for the first outcome in `session`, then long enough for a wrong second one, and returns the only one. */
async function onlyOutcomeIn(session: SessionId): Promise<string> {
	await eventually("an outcome", async () => (await outcomesIn(session)).length > 0);
	await pause(2_000);
	const outcomes = await outcomesIn(session);
	assert.equal(outcomes.length, 1, JSON.stringify(outcomes));
	return outcomes[0]!;
}

/** One line of the mock agy's log. */
type MockEvent = { event: string; pid?: number; method?: string; params?: { prompt?: Array<{ text: string }> } };

/** Reads the mock agy's log. */
function mockEvents(): MockEvent[] {
	if (!existsSync(join(dir, "acp.jsonl"))) return [];
	const lines = readFileSync(join(dir, "acp.jsonl"), "utf8").split("\n").filter(Boolean);
	return lines.map((line) => JSON.parse(line) as MockEvent);
}

/** The process id of the mock agy started last. */
function mockWorkerPid(): number {
	return mockEvents().findLast((event) => event.event === "spawned")!.pid!;
}

/** What the hook last recorded of a conversation, if anything. */
function hookStatus(conversationId: string): string | undefined {
	try {
		const file = join(dir, "embassy", "sessions", `${conversationId}.json`);
		return (JSON.parse(readFileSync(file, "utf8")) as { status: string }).status;
	} catch {
		return undefined;
	}
}

/** Sets up a prompt that was just sent to a conversation in agy's shared server, watched by `session`. */
async function openShared(agyConversationId: string, session: SessionId, mode: "once" | "every_turn"): Promise<void> {
	await t.host.root(async (ctx) => {
		const embassy = await ctx.get(EmbassyStore, {});
		await embassy.openRun({ agyConversationId, host: "shared", watches: [{ roamSession: session, mode }] }, ctx);
	}, context);
}

/** Lists the prompts the mock agy got. */
function prompts(): string[] {
	return mockEvents().flatMap((event) => (event.method === "session/prompt" ? [event.params!.prompt![0]!.text] : []));
}

/** Writes agy's records of one background task that still runs, `task-9`, and of one for each way to end. */
function writeTasks(conversationId: string): void {
	const own = join(dir, "agy-home", "brain", conversationId, ".system_generated");
	for (const sub of ["logs", "messages"]) mkdirSync(join(own, sub), { recursive: true });
	const at = (minute: number) => `2026-01-01T10:0${minute}:00Z`;
	const started = (name: string, minute: number, command: string) => ({
		type: "GENERIC",
		created_at: at(minute),
		content: `Created At: ${at(minute)}\nTool is running as a background task with task id: ${conversationId}/${name}\nTask Description: ${command}\nTask logs are available at: file:///log`,
	});
	const steps = [
		started("task-3", 1, "stopped with its agy"),
		started("task-4", 3, "finished"),
		started("task-5", 3, "canceled"),
		started("task-6", 3, "canceled by Gemini"),
		{ type: "GENERIC", created_at: at(4), content: `Task "${conversationId}/task-6" cancelled.` },
		started("task-9", 5, "cd app &&\nnpm run build"),
	];
	writeFileSync(join(own, "logs", "transcript_full.jsonl"), steps.map((step) => JSON.stringify(step)).join("\n"));
	const notices = [
		{
			sender: "system",
			timestamp: at(2),
			content: "[Notice] All your subagents and background tasks have been stopped",
		},
		...["task-4 finished", "task-5 was canceled", "task-9: Notification timeout reached"].map((messageTitle) => ({
			sender: `${conversationId}/${messageTitle.slice(0, 6)}`,
			timestamp: at(6),
			renderDetails: { messageTitle },
		})),
	];
	notices.forEach((notice, i) => {
		writeFileSync(join(own, "messages", `${i}.json`), JSON.stringify(notice));
	});
}

/** Reports a turn's answer as the hook does. */
async function reportAnswer(conversationId: string, stepIndex: number, finalResponse: string): Promise<number> {
	const response = await fetch(`http://127.0.0.1:${t.port}/embassy/agy/turn-ended`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
		body: JSON.stringify({ conversationId, stepIndex, terminationReason: "NO_TOOL_CALL", finalResponse }),
	});
	const { delivered, pending } = (await response.json()) as { delivered: number; pending: number };
	return delivered + pending;
}

/** Writes AGY's summary row for a conversation whose turn ended at `modified` (the time of its last step). */
function writeSummary(conversationId: string, notFullyIdle: 0 | 1, modified = new Date().toISOString()): void {
	using db = new DatabaseSync(join(dir, "agy-home", "conversation_summaries.db"));
	db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
		conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT,
		workspace_uris TEXT, status TEXT, not_fully_idle NUMERIC, killed NUMERIC, non_top_level NUMERIC)`);
	db.prepare(`INSERT OR REPLACE INTO conversation_summaries VALUES (?, 'T', '', 1, ?, '[]', ?, ?, 0, 0)`).run(
		conversationId,
		modified,
		"CASCADE_RUN_STATUS_IDLE",
		notFullyIdle,
	);
}

/** Writes the hook's record of a conversation, as of `at`. */
function writeHookSession(conversationId: string, status: "active" | "background" | "idle", at = Date.now()): void {
	writeFileSync(
		join(dir, "embassy", "sessions", `${conversationId}.json`),
		JSON.stringify({
			conversationId,
			cwd: dir,
			transcriptPath: "",
			modelName: "",
			status,
			startedAt: at,
			updatedAt: at,
		}),
	);
}

describe("agy-embassy watch outcomes", () => {
	it("tells the watcher when a background task dies and agy takes no further turn", async () => {
		await start();
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		const spawned = await peers.spawn({ prompt: "background task canceled", cwd: dir }, context);

		const notice = await onlyOutcomeIn(session);
		assert.match(notice, /stopped without a final report/);
		assert.match(notice, /Run npm run check was canceled/);
		assert.match(notice, /Waiting for the check to finish\./);
		const status = await peers.status({}, context);
		assert.deepEqual(status.watches, []);
		assert.deepEqual(status.busyConversations, []);

		// The hook's last word was "background"; a message must still get through now that nothing runs.
		const sent = await peers.send({ conversationId: spawned.conversationId, text: "Report now", cwd: dir }, context);
		assert.equal(sent.delivery, "resumed");
		await eventually("the message", () => prompts().includes("Report now"));
		await close();
	});

	it("delivers only the final answer, once, when the background task finishes", async () => {
		await start();
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		await peers.spawn({ prompt: "background task finishes", cwd: dir, watch: "every_turn" }, context);

		const answer = await onlyOutcomeIn(session);
		assert.match(answer, /turn finished/);
		assert.match(answer, /jade-otter/);
		assert.doesNotMatch(answer, /Waiting for the check/);
		await close();
	});

	it("tells the watcher when agy crashes, and starts a new worker for the next message", async () => {
		await start();
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		const { conversationId } = await peers.spawn({ prompt: "background task crashes", cwd: dir }, context);
		// A crashed agy never clears its own "still working" mark.
		writeSummary(conversationId, 1);

		const notice = await onlyOutcomeIn(session);
		assert.match(notice, /exited unexpectedly/);
		assert.deepEqual((await peers.status({}, context)).warmConversations, []);

		const sent = await peers.send({ conversationId, text: "background task finishes", cwd: dir }, context);
		assert.equal(sent.delivery, "resumed");
		await eventually("the answer", async () => (await outcomesIn(session)).some((text) => /jade-otter/.test(text)));
		await close();
	});

	it("stops a worker whose task hangs past the quiet limit, and tells the watcher", async () => {
		await start({ limits: { quietLimitMs: 2_500 } });
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		const { conversationId } = await peers.spawn({ prompt: "background task hangs", cwd: dir }, context);
		await pause(1_000);
		// Until then the pending task counts as work: neither the reaper nor a notice may touch it.
		assert.deepEqual((await peers.status({}, context)).busyConversations, [conversationId]);
		assert.deepEqual(await outcomesIn(session), []);

		const error = await onlyOutcomeIn(session);
		assert.match(error, /Gemini ERROR: the embassy gave up waiting/);
		assert.match(error, /Reason: a background task was still running after 3 seconds without a sign of life/);
		assert.match(error, new RegExp(`Conversation: ${conversationId}\\n- Folder: ${dir}\\n`));
		assert.match(error, /Run started.*: 20\d\d-.*\n- Last sign of life: 20\d\d-/);
		assert.match(error, /ended: task-2, log .*\/tasks\/task-2\.log \(last written 20\d\d-/);
		assert.match(error, /stopped its agy worker, and the worker's tasks with it/);
		assert.match(error, /janbam__agyembassy__read.*janbam__agyembassy__send/);
		assert.match(error, /task-2 is: npm run check\n\nIts last message .*\n\nWaiting for the check/);
		assert.deepEqual((await peers.status({}, context)).warmConversations, []);
		await close();
	});

	it("passes a message on while a background task runs, and still delivers one outcome", async () => {
		await start();
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		const { conversationId } = await peers.spawn({ prompt: "background task hangs", cwd: dir }, context);
		await eventually("the wait", () => hookStatus(conversationId) === "background");
		const sent = await peers.send({ conversationId, text: "background task finishes", cwd: dir }, context);
		assert.equal(sent.delivery, "resumed");
		assert.match(await onlyOutcomeIn(session), /jade-otter/);
		await close();
	});

	it("tells other watchers that a worker was closed, but not the session that closed it", async () => {
		await start();
		const closer = await makeSession("Closer");
		const other = await makeSession("Other");
		const a = await peersOf(closer);
		const b = await peersOf(other);
		const { conversationId } = await a.peers.spawn({ prompt: "background task hangs", cwd: dir }, context);
		await b.peers.watch({ conversationId }, context);

		const closed = await a.peers.close({ conversationId }, context);
		assert.deepEqual([closed.closed, closed.unwatched], [true, 1]);
		assert.match(await onlyOutcomeIn(other), /closed its agy worker/);
		assert.deepEqual(await outcomesIn(closer), []);
		await a.close();
		await b.close();
	});

	it("delivers the answer from the transcript when the hook's callback can't reach Pi Roam", async () => {
		await start({ callback: false });
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		await peers.spawn({ prompt: "background task finishes", cwd: dir }, context);
		const answer = await onlyOutcomeIn(session);
		assert.match(answer, /turn finished.*reported late/);
		assert.match(answer, /jade-otter/);
		await close();
	});

	it("settles after a restart what a previous Pi Roam process left open", async () => {
		await start();
		const session = await makeSession("Watcher");
		await t.host.root(async (ctx) => {
			// A run and a watch without a worker are exactly what a killed Pi Roam leaves in its state file.
			const embassy = await ctx.get(EmbassyStore, {});
			await embassy.watch({ agyConversationId: "conv-old", roamSession: session, mode: "once" }, ctx);
			await embassy.openRun({ agyConversationId: "conv-old", host: "acp" }, ctx);
		}, context);
		assert.match(await onlyOutcomeIn(session), /worker process is gone/);
	});

	it("watches a conversation in agy's shared server by agy's own records", async () => {
		await start();
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		writeHookSession("conv-shared", "background");
		const lastStep = new Date().toISOString();
		writeSummary("conv-shared", 1, lastStep);
		await peers.watch({ conversationId: "conv-shared" }, context);
		await pause(1_000);
		assert.deepEqual(await outcomesIn(session), [], "the task still runs");

		// All that agy does when a background task is cancelled there; the time of the last step stays.
		writeSummary("conv-shared", 0, lastStep);
		assert.match(await onlyOutcomeIn(session), /background task ended and agy took no further turn/);
		await close();
	});

	it("still passes on a message that was queued when agy crashed", async () => {
		await start();
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		const { conversationId } = await peers.spawn({ prompt: "background task hangs", cwd: dir }, context);
		await eventually("the wait", () => hookStatus(conversationId) === "background");
		// A turn is under way, so this one waits in the inbox; then the worker dies without another hook event.
		writeHookSession(conversationId, "active");
		writeSummary(conversationId, 1);
		const sent = await peers.send({ conversationId, text: "background task finishes", cwd: dir }, context);
		assert.equal(sent.delivery, "queued_mid_turn");
		process.kill(mockWorkerPid(), "SIGKILL");

		await eventually("the answer", async () => (await outcomesIn(session)).some((text) => /jade-otter/.test(text)));
		await close();
	});

	it("continues a conversation in agy's shared server after giving up on its hung task", async () => {
		await start({ limits: { quietLimitMs: 1_500 } });
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		writeHookSession("conv-shared", "background");
		writeSummary("conv-shared", 1);
		writeTasks("conv-shared");
		await peers.watch({ conversationId: "conv-shared" }, context);
		const error = await onlyOutcomeIn(session);
		assert.match(error, /ERROR: the embassy gave up waiting[\s\S]*without a sign of life/);
		assert.match(error, /nothing was stopped; .* may still be running/);
		assert.match(error, /task-9 is: cd app &&\nnpm run build/);
		assert.doesNotMatch(error, /task-[3-6]/, "these have ended");

		// AGY's own record still says "not idle", which must not hold the next message back.
		const sent = await peers.send({ conversationId: "conv-shared", text: "Report now", cwd: dir }, context);
		assert.equal(sent.delivery, "resumed");
		await close();
	});

	it("gives up on a run that shows signs of life but never ends", async () => {
		await start();
		const session = await makeSession("Watcher");
		writeHookSession("conv-polling", "active");
		await t.host.root(async (ctx) => {
			const watch = { roamSession: session, mode: "once" } as const;
			const startedAt = (epochNow() - 7 * 3_600_000) as ReturnType<typeof epochNow>;
			const run = { agyConversationId: "conv-polling", host: "shared", startedAt } as const;
			await (await ctx.get(EmbassyStore, {})).openRun({ ...run, watches: [watch] }, ctx);
		}, context);
		assert.match(await onlyOutcomeIn(session), /ERROR[\s\S]*its turn was still running after 6 hours in total/);
	});

	it("tells a session that it gave up even past the anti-loop cap, which still holds back answers", async () => {
		await start({ limits: { quietLimitMs: 2_500 } });
		const session = await makeSession("Watcher");
		const agyConversationId = "conv-capped";
		await t.host.root(async (ctx) => {
			const embassy = await ctx.get(EmbassyStore, {});
			for (let turn = 0; turn < TURNS_MAX; turn++) {
				const watch = await embassy.watch({ agyConversationId, roamSession: session, mode: "once" }, ctx);
				await embassy.markDelivered({ watchId: watch.id }, ctx);
			}
		}, context);
		await openShared(agyConversationId, session, "once");
		writeHookSession(agyConversationId, "active");
		assert.equal(await reportAnswer(agyConversationId, 5, "One too many"), 0);
		await openShared(agyConversationId, session, "once");
		writeHookSession(agyConversationId, "active");
		assert.match(await onlyOutcomeIn(session), /ERROR: the embassy gave up waiting/);
	});

	it("names a hung task's log, but not its command, where Gemini has no send access", async () => {
		await start({ limits: { quietLimitMs: 1_500 } });
		const session = await makeSession("Private", "private");
		const { peers, close } = await peersOf(session);
		await peers.spawn({ prompt: "background task hangs", cwd: dir }, context);
		const error = await onlyOutcomeIn(session);
		assert.match(error, /ERROR[\s\S]*task-2\.log[\s\S]*no send access/);
		assert.doesNotMatch(error, /npm run check|Waiting for the check/);
		await close();
	});

	it("leaves a short turn's answer to the hook although the supervisor saw rest before it began", async () => {
		await start();
		const session = await makeSession("Watcher");
		await openShared("conv-fast", session, "every_turn");
		await pause(LIMITS.restGraceMs * 2);
		// The whole turn happens between two looks, and its callback takes a moment.
		writeHookSession("conv-fast", "idle");
		await pause(LIMITS.restGraceMs / 2);
		assert.equal(await reportAnswer("conv-fast", 3, "Quick answer"), 1);
		assert.match(await onlyOutcomeIn(session), /NO_TOOL_CALL.*\n\nQuick answer/);
	});

	it("keeps a new message back until the last turn's answer is in, so each gets its own outcome", async () => {
		await start({ limits: { restGraceMs: 5_000 } });
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		await openShared("conv-late", session, "once");
		// The turn has ended, but its callback is still on its way when the next message comes.
		writeHookSession("conv-late", "idle");
		const sent = await peers.send(
			{ conversationId: "conv-late", text: "background task finishes", cwd: dir },
			context,
		);
		assert.equal(sent.delivery, "queued_mid_turn");
		assert.equal(await reportAnswer("conv-late", 90, "Answer of the turn before"), 1);
		await eventually("both outcomes", async () => (await outcomesIn(session)).length === 2);
		const [first, second] = await outcomesIn(session);
		assert.match(first!, /Answer of the turn before/);
		assert.match(second!, /jade-otter/);
		await close();
	});

	it("gives sessions whose messages wait for the last turn's outcome only the answer to their own", async () => {
		await start({ limits: { restGraceMs: 1_500 } });
		const [first, second, third] = [await makeSession("A"), await makeSession("B"), await makeSession("C")];
		await openShared("conv-queue", first, "once");
		writeHookSession("conv-queue", "idle");
		const others = [await peersOf(second), await peersOf(third)];
		for (const { peers } of others) {
			const text = "background task finishes";
			const sent = await peers.send({ conversationId: "conv-queue", text, cwd: dir }, context);
			assert.equal(sent.delivery, "queued_mid_turn");
		}
		assert.equal(await reportAnswer("conv-queue", 90, "Only for A"), 1);
		assert.match(await onlyOutcomeIn(first), /Only for A/);
		// The first of the two messages to become a prompt has its turn take the other one along.
		for (const session of [second, third]) assert.match(await onlyOutcomeIn(session), /jade-otter/);
		assert.equal(prompts().length, 1);
		for (const { close } of others) await close();
	});

	it("answers a session whose message arrives while another one's turn is still starting", async () => {
		env.MOCK_ACP_LOAD_MS = "1500";
		await start();
		const [first, second] = [await makeSession("A"), await makeSession("B")];
		const [a, b] = [await peersOf(first), await peersOf(second)];
		const message = { conversationId: "conv-starting", text: "background task finishes", cwd: dir };
		const starting = a.peers.send(message, context);
		await eventually("the load", () => mockEvents().some((event) => event.method === "session/load"));
		assert.equal((await b.peers.send(message, context)).delivery, "queued_mid_turn");
		assert.equal((await starting).delivery, "resumed");
		// The starting turn's first hook takes the second message along.
		for (const session of [first, second]) assert.match(await onlyOutcomeIn(session), /jade-otter/);
		assert.equal(prompts().length, 1);
		for (const { close } of [a, b]) await close();
	});

	it("doesn't wake a session with the end of a turn that never took its message", async () => {
		await start();
		const [first, second] = [await makeSession("A"), await makeSession("B")];
		const [a, b] = [await peersOf(first), await peersOf(second)];
		const { conversationId } = await a.peers.spawn({ prompt: "background task hangs", cwd: dir }, context);
		await eventually("the wait", () => hookStatus(conversationId) === "background");
		// A turn is under way, so the message waits in the inbox; then the worker dies without another hook event.
		writeHookSession(conversationId, "active");
		writeSummary(conversationId, 1);
		await b.peers.send({ conversationId, text: "background task finishes", cwd: dir }, context);
		process.kill(mockWorkerPid(), "SIGKILL");
		assert.match(await onlyOutcomeIn(first), /stopped without a final report/);
		assert.match(await onlyOutcomeIn(second), /jade-otter/);
		for (const { close } of [a, b]) await close();
	});

	it("gives a waiting message's watch to the turn that took it, not to one that ends while it becomes a prompt", async () => {
		await start();
		const session = await makeSession("Watcher");
		const agyConversationId = "conv-claimed";
		const watch = { roamSession: session, mode: "once" } as const;
		await t.host.root(async (ctx) => {
			const embassy = await ctx.get(EmbassyStore, {});
			const queue = () =>
				embassy.enqueueInbox({ agyConversationId, fromName: "B", text: "Hi", mode: "steer", watch }, ctx);
			const promoted = await queue();
			await embassy.claimInboxItem({ agyConversationId, messageId: promoted.id, promote: true }, ctx);
			assert.equal((await embassy.takeOutcome({ agyConversationId }, ctx)).watches.length, 0);
			// Taken by the turn under way: its agent read the inbox with a tool.
			const read = await queue();
			await embassy.claimInboxItem({ agyConversationId, messageId: read.id }, ctx);
			assert.equal((await embassy.takeOutcome({ agyConversationId }, ctx)).watches.length, 1);
		}, context);
	});

	it("reports a turn that ended before its spawn could register the watch", async () => {
		await start();
		const session = await makeSession("Watcher");
		const startedAt = epochNow();
		writeHookSession("conv-quick", "idle", startedAt + 1);
		assert.equal(await reportAnswer("conv-quick", 1, "Too early for anybody"), 0);
		await t.host.root(async (ctx) => {
			const watch = { roamSession: session, mode: "once" } as const;
			const run = { agyConversationId: "conv-quick", host: "acp", startedAt } as const;
			await (await ctx.get(EmbassyStore, {})).openRun({ ...run, watches: [watch] }, ctx);
		}, context);
		assert.match(await onlyOutcomeIn(session), /turn finished \(reported late\)/);
	});

	it("leaves a newer turn's record alone when an older run is settled late", async () => {
		await start();
		await t.host.root(async (ctx) => {
			const embassy = await ctx.get(EmbassyStore, {});
			const old = await embassy.openRun({ agyConversationId: "conv-newer", host: "shared" }, ctx);
			await embassy.openRun({ agyConversationId: "conv-newer", host: "shared" }, ctx);
			writeHookSession("conv-newer", "active");
			await embassy.takeOutcome({ agyConversationId: "conv-newer", runId: old.id }, ctx);
		}, context);
		assert.equal(await hookStatus("conv-newer"), "active");
	});

	it("doesn't open a second run while the first one's outcome is being delivered", async () => {
		await start();
		const session = await makeSession("Watcher");
		await openShared("conv-busy", session, "every_turn");
		await t.host.root(async (ctx) => {
			const embassy = await ctx.get(EmbassyStore, {});
			assert.equal((await embassy.takeOutcome({ agyConversationId: "conv-busy" }, ctx)).watches.length, 1);
			await embassy.adoptRun({ agyConversationId: "conv-busy", host: "shared" }, ctx);
			assert.deepEqual(await embassy.openRuns({}, ctx), []);
		}, context);
	});

	it("tells a session that Gemini may not write to, at once and when woken, but without Gemini's text", async () => {
		await start({ known: false });
		const session = await makeSession("Private", "private");
		const { peers, close } = await peersOf(session);
		// Somebody else who may write there connects first; that must not make them Gemini.
		await outcomesIn(session);
		const spawned = await peers.spawn({ prompt: "background task finishes", cwd: dir }, context);
		assert.match(spawned.warning ?? "", /Not known yet/);
		const answer = await onlyOutcomeIn(session);
		assert.match(answer, /turn finished/);
		assert.match(answer, /no send access.*janbam__agyembassy__read/);
		assert.doesNotMatch(answer, /jade-otter/);

		const { conversationId } = spawned;
		const sent = await peers.send({ conversationId, text: "background task canceled", cwd: dir }, context);
		assert.equal(sent.watched, true);
		assert.match(sent.warning ?? "", /no send access/);
		await eventually("the notice", async () => (await outcomesIn(session)).length === 2);
		const notice = (await outcomesIn(session))[1]!;
		assert.match(notice, /a background task was cancelled/);
		assert.match(notice, /no send access/);
		assert.doesNotMatch(notice, /Waiting for the check|npm run check/);
		assert.match((await peers.watch({ conversationId }, context)).warning ?? "", /no send access/);
		await close();
	});

	it("withholds Gemini's text when a session turns Private while Gemini works", async () => {
		await start();
		const session = await makeSession("Turns Private");
		const { peers, close } = await peersOf(session);
		const { conversationId, warning } = await peers.spawn({ prompt: "background task hangs", cwd: dir }, context);
		assert.equal(warning, undefined);
		await eventually("the wait", () => hookStatus(conversationId) === "background");
		await setGeminiRole(session, "none");
		await peers.send({ conversationId, text: "background task canceled", cwd: dir }, context);
		const notice = await onlyOutcomeIn(session);
		assert.match(notice, /Gemini has no send access to this session/);
		assert.doesNotMatch(notice, /Waiting for the check/);
		await close();
	});

	it("gives no warning to a session that Gemini may write to", async () => {
		await start();
		const session = await makeSession("Open");
		const { peers, close } = await peersOf(session);
		assert.equal((await peers.watch({ conversationId: "conv-any" }, context)).warning, undefined);
		await close();
	});

	it("tells every watcher when the owner closes a worker", async () => {
		await start();
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		const { conversationId } = await peers.spawn({ prompt: "background task hangs", cwd: dir }, context);
		const client = await t.client(jan, context);
		await (await client.get(EmbassyPeers, {}, context)).close({ conversationId }, context);
		assert.match(await onlyOutcomeIn(session), /its agy worker was closed/);
		await client.close(context);
		await close();
	});

	it("keeps a worker whose older prompt fails because a newer one took over", async () => {
		Object.assign(process.env, env, { MOCK_ACP_OLDER_FAILS: "1" });
		const acp = new AcpTransport({
			command: process.execPath,
			leadingArgs: [MOCK_ACP],
			containSlice: false,
			onRefusal: () => {},
		});
		try {
			for (const prompt of ["background task hangs", "background task hangs"]) {
				await acp.resume({ conversationId: "conv-two", cwd: dir, prompt });
				await pause(500);
			}
			assert.equal(acp.isBusy("conv-two"), true);
		} finally {
			delete process.env.MOCK_ACP_OLDER_FAILS;
			await acp.shutdown();
		}
	});

	it("hands two messages sent at once to one agy, one after the other", async () => {
		await start();
		const session = await makeSession("Watcher");
		const { peers, close } = await peersOf(session);
		const sent = await Promise.all(
			["First", "Second"].map((text) => peers.send({ conversationId: "conv-idle", text, cwd: dir }, context)),
		);
		assert.deepEqual(sent.map((result) => result.delivery).sort(), ["queued_mid_turn", "resumed"]);
		await eventually("both messages", () => prompts().length === 2);
		assert.equal(mockEvents().filter((event) => event.event === "spawned").length, 1);
		await close();
	});

	it("announces the anti-loop cap transition on delivery 8, stays silent on repeats, exposes cap state on blocked watches, and clears on reset", async () => {
		await start();
		const session = await makeSession("Cap Watcher");
		const { peers, close } = await peersOf(session);
		const cid = "conv-cap-flow";

		// Deliveries 1..7 arrive cleanly with no cap notice.
		for (let i = 1; i < TURNS_MAX; i++) {
			await openShared(cid, session, "once");
			assert.equal(await reportAnswer(cid, i, `Reply ${i}`), 1);
			await eventually(`delivery ${i}`, async () => (await outcomesIn(session)).length === i);
		}
		const beforeCap = await outcomesIn(session);
		assert.equal(beforeCap.length, TURNS_MAX - 1);
		for (const msg of beforeCap) {
			assert.doesNotMatch(msg, /anti-loop cap/i);
		}

		// Delivery 8 (threshold) carries both the answer and the one-time cap transition notice.
		await openShared(cid, session, "once");
		assert.equal(await reportAnswer(cid, TURNS_MAX, "Reply 8 final before cap"), 1);
		await eventually("delivery 8", async () => (await outcomesIn(session)).length === TURNS_MAX);
		const eighth = (await outcomesIn(session))[TURNS_MAX - 1]!;
		assert.match(eighth, /Reply 8 final before cap/);
		assert.match(eighth, /anti-loop cap/i);

		// Calling watch or send while capped exposes cap state and a clear warning; status.watches reflects capped: true.
		const blockedWatch = await peers.watch({ conversationId: cid, mode: "every_turn" }, context);
		assert.equal(blockedWatch.turns, TURNS_MAX);
		assert.equal(blockedWatch.capped, true);
		assert.equal(blockedWatch.turnsMax, TURNS_MAX);
		assert.match(blockedWatch.warning ?? "", /anti-loop cap/i);

		const stCapped = await peers.status({}, context);
		const listedWatch = stCapped.watches.find((w) => w.agyConversationId === cid);
		assert.equal(listedWatch?.capped, true);

		writeHookSession(cid, "active");
		const blockedSend = await peers.send({ conversationId: cid, text: "Queued while capped", cwd: dir }, context);
		assert.equal(blockedSend.watched, true);
		assert.equal(blockedSend.watchCapped, true);
		assert.equal(blockedSend.watchTurns, TURNS_MAX);
		assert.equal(blockedSend.watchTurnsMax, TURNS_MAX);
		assert.match(blockedSend.warning ?? "", /anti-loop cap/i);

		const optOutSend = await peers.send({ conversationId: cid, text: "No watch", cwd: dir, watch: "none" }, context);
		assert.equal(optOutSend.watched, false);
		assert.equal(optOutSend.watchCapped, undefined);
		assert.equal(optOutSend.warning, undefined);

		// Deliveries 9 and 10 (repeats past threshold) stay silent: no repeated notices, no notification loop.
		await openShared(cid, session, "every_turn");
		assert.equal(await reportAnswer(cid, TURNS_MAX + 1, "Reply 9 blocked"), 0);
		await openShared(cid, session, "every_turn");
		assert.equal(await reportAnswer(cid, TURNS_MAX + 2, "Reply 10 blocked"), 0);
		await pause(600);
		assert.equal((await outcomesIn(session)).length, TURNS_MAX);

		// Resetting pair turns clears cap state and restores ordinary deliveries without cap notice.
		await t.host.root(
			async (ctx) => (await ctx.get(EmbassyStore, {})).resetPairTurns({ roamSession: session }, ctx),
			context,
		);
		const resetWatch = await peers.watch({ conversationId: cid, mode: "once" }, context);
		assert.equal(resetWatch.turns, 0);
		assert.equal(resetWatch.capped, false);
		assert.equal(resetWatch.warning, undefined);

		await openShared(cid, session, "once");
		assert.equal(await reportAnswer(cid, TURNS_MAX + 3, "Reply after reset"), 1);
		await eventually("delivery after reset", async () => (await outcomesIn(session)).length === TURNS_MAX + 1);
		const afterReset = (await outcomesIn(session))[TURNS_MAX]!;
		assert.match(afterReset, /Reply after reset/);
		assert.doesNotMatch(afterReset, /anti-loop cap/i);
		await close();
	});

	it("shows the anti-loop cap transition on a Private session without disclosing Gemini text and preserves give-up bypass without repeating the cap notice", async () => {
		await start({ limits: { quietLimitMs: 2_000 } });
		const session = await makeSession("Private Capped", "private");
		const { peers, close } = await peersOf(session);
		const cid = "conv-private-cap";

		// Advance pairTurns to TURNS_MAX - 1 so the next delivery is the exact threshold delivery (#8).
		await t.host.root(async (ctx) => {
			const embassy = await ctx.get(EmbassyStore, {});
			for (let i = 0; i < TURNS_MAX - 1; i++) {
				const w = await embassy.watch({ agyConversationId: cid, roamSession: session, mode: "once" }, ctx);
				await embassy.markDelivered({ watchId: w.id }, ctx);
			}
		}, context);

		await openShared(cid, session, "once");
		assert.equal(await reportAnswer(cid, TURNS_MAX, "TOP-SECRET-GEMINI-WORDS"), 1);
		await eventually("private threshold delivery", async () => (await outcomesIn(session)).length === 1);
		const thresholdMsg = (await outcomesIn(session))[0]!;
		assert.match(thresholdMsg, /anti-loop cap/i);
		assert.match(thresholdMsg, /no send access/i);
		assert.doesNotMatch(thresholdMsg, /TOP-SECRET-GEMINI-WORDS/);

		// Blocked watch on a Private session reports BOTH access and cap warnings.
		const blockedWatch = await peers.watch({ conversationId: cid, mode: "once" }, context);
		assert.equal(blockedWatch.capped, true);
		assert.match(blockedWatch.warning ?? "", /no send access/i);
		assert.match(blockedWatch.warning ?? "", /anti-loop cap/i);

		// Give-up bypass still wakes the capped Private session without repeating the cap transition notice or leaking text.
		await openShared(cid, session, "once");
		writeHookSession(cid, "active");
		await eventually("give-up bypass while capped", async () => (await outcomesIn(session)).length === 2);
		const giveUpMsg = (await outcomesIn(session))[1]!;
		assert.match(giveUpMsg, /ERROR: the embassy gave up waiting/);
		assert.match(giveUpMsg, /no send access/i);
		assert.doesNotMatch(giveUpMsg, /anti-loop cap/i);
		await close();
	});

	it("serializes concurrent 7/8/9 every_turn completions coherently, consumes cap-blocked once watches, preserves failed slots, and withholds Private text", async () => {
		await start();
		const openSession = await makeSession("Overlap Open");
		const privateSession = await makeSession("Overlap Private", "private");
		const openPeers = await peersOf(openSession);
		const cid = "conv-cap-overlap";

		// 1. Seed both open and Private sessions at TURNS_MAX - 2 (6) with `every_turn` watches.
		await t.host.root(async (ctx) => {
			const embassy = await ctx.get(EmbassyStore, {});
			for (const s of [openSession, privateSession]) {
				for (let i = 0; i < TURNS_MAX - 2; i++) {
					const w = await embassy.watch({ agyConversationId: cid, roamSession: s, mode: "once" }, ctx);
					await embassy.markDelivered({ watchId: w.id }, ctx);
				}
				await embassy.watch({ agyConversationId: cid, roamSession: s, mode: "every_turn" }, ctx);
			}
		}, context);

		// Fire 3 concurrent turn completions (7, 8, 9) simultaneously!
		await Promise.all([
			reportAnswer(cid, 7, "OVERLAP-SECRET-7"),
			reportAnswer(cid, 8, "OVERLAP-SECRET-8"),
			reportAnswer(cid, 9, "OVERLAP-SECRET-9"),
		]);

		// Both sessions must receive exactly 2 deliveries (7 and 8), never a 9th, with exactly one cap transition notice.
		await eventually(
			"open session got 2 overlap deliveries",
			async () => (await outcomesIn(openSession)).length === 2,
		);
		await eventually(
			"private session got 2 overlap deliveries",
			async () => (await outcomesIn(privateSession)).length === 2,
		);
		await pause(800);

		const openMsgs = await outcomesIn(openSession);
		assert.equal(openMsgs.length, 2, `expected 2 deliveries (7 and 8), got: ${JSON.stringify(openMsgs)}`);
		assert.equal(
			openMsgs.filter((m) => /anti-loop cap/i.test(m)).length,
			1,
			"threshold notice must appear exactly once",
		);
		assert.doesNotMatch(openMsgs[0]!, /anti-loop cap/i, "7th delivery must not carry cap notice");
		assert.match(openMsgs[1]!, /anti-loop cap/i, "8th delivery must carry cap notice");

		const privateMsgs = await outcomesIn(privateSession);
		assert.equal(privateMsgs.length, 2);
		assert.equal(privateMsgs.filter((m) => /anti-loop cap/i.test(m)).length, 1);
		for (const m of privateMsgs) {
			assert.match(m, /no send access/i);
			assert.doesNotMatch(m, /OVERLAP-SECRET-/);
		}

		// Blocked sender sees cap state; after human reset, `every_turn` resumes cleanly.
		writeHookSession(cid, "active");
		const blockedSend = await openPeers.peers.send(
			{ conversationId: cid, text: "Sent while capped", cwd: dir },
			context,
		);
		assert.equal(blockedSend.watchCapped, true);
		assert.equal(blockedSend.watchTurns, TURNS_MAX);

		// 2. A completed cap-blocked `once` watch is consumed and must NOT revive after human reset on an unrelated turn.
		const onceCid = "conv-cap-once-consume";
		await t.host.root(async (ctx) => {
			const embassy = await ctx.get(EmbassyStore, {});
			for (let i = 0; i < TURNS_MAX; i++) {
				const w = await embassy.watch({ agyConversationId: onceCid, roamSession: openSession, mode: "once" }, ctx);
				await embassy.markDelivered({ watchId: w.id }, ctx);
			}
			await embassy.watch({ agyConversationId: onceCid, roamSession: openSession, mode: "once" }, ctx);
		}, context);
		assert.equal(await reportAnswer(onceCid, 1, "Blocked turn 9"), 0);
		const remainingOnce = await t.host.root(
			async (ctx) => (await ctx.get(EmbassyStore, {})).listWatches({ agyConversationId: onceCid }, ctx),
			context,
		);
		assert.deepEqual(remainingOnce, [], "completed cap-blocked once watch must be consumed");

		// Reset pair turns: unrelated turn 10 on onceCid must NOT revive the dropped once watch, while openSession's
		// `every_turn` watch on `cid` DOES resume cleanly!
		await t.host.root(
			async (ctx) => (await ctx.get(EmbassyStore, {})).resetPairTurns({ roamSession: openSession }, ctx),
			context,
		);
		assert.equal(await reportAnswer(onceCid, 2, "Unrelated turn 10"), 0);
		assert.equal(await reportAnswer(cid, 10, "Resumed after reset"), 1);
		await eventually("every_turn resumed after reset", async () => (await outcomesIn(openSession)).length === 3);
		assert.match((await outcomesIn(openSession))[2]!, /Resumed after reset/);

		// 3. Failed delivery at TURNS_MAX - 1 must NOT advance pairTurns or leak the threshold slot.
		const failCid = "conv-cap-fail";
		const missingSession = ids.session("missing-session");
		const runtime = (await t.host.registry(ServerRuntime, context)).value;
		await t.host.root(async (ctx) => {
			const embassy = await ctx.get(EmbassyStore, {});
			for (let i = 0; i < TURNS_MAX - 1; i++) {
				const w = await embassy.watch(
					{ agyConversationId: failCid, roamSession: missingSession, mode: "once" },
					ctx,
				);
				await embassy.markDelivered({ watchId: w.id }, ctx);
			}
			const w = await embassy.watch(
				{ agyConversationId: failCid, roamSession: missingSession, mode: "every_turn" },
				ctx,
			);
			await deliverToWatches({
				runtime,
				store: embassy,
				conversationId: failCid,
				watches: [w],
				outcome: { headline: "turn finished", words: "Will fail" },
				gemini: gemini.person,
				author: EMBASSY_AUTHOR,
				requestId: "fail-at-7",
				retryAfterMs: [],
			});
			const turnsAfterFailure = await embassy.pairTurnsOf(
				{ agyConversationId: failCid, roamSession: missingSession },
				ctx,
			);
			assert.equal(turnsAfterFailure, TURNS_MAX - 1, "failed delivery must not advance pairTurns or leak slot");
		}, context);

		await openPeers.close();
	});

	it("counts confirmed growth of a still-pending task log as activity, handles rotation, and never leaks log contents", async () => {
		await start({ limits: { quietLimitMs: 1_000 } });
		const session = await makeSession("Growing Task");
		const { peers, close } = await peersOf(session);
		const cid = "conv-log-grow";
		writeHookSession(cid, "background");
		writeSummary(cid, 1);
		writeTasks(cid);

		// Create the known AGY task log for the still-pending `task-9`.
		const taskLog = join(dir, "agy-home", "brain", cid, ".system_generated", "tasks", "task-9.log");
		mkdirSync(join(dir, "agy-home", "brain", cid, ".system_generated", "tasks"), { recursive: true });
		writeFileSync(taskLog, "initial\n");
		await peers.watch({ conversationId: cid }, context);

		// Keep appending to task-9.log well past `quietLimitMs` (1s -> 2.4s), including a log rotation mid-run.
		for (let i = 1; i <= 8; i++) {
			await pause(300);
			if (i === 4) {
				// Simulate log rotation: replace inode with smaller file, then append on next tick so growth resumes cleanly.
				rmSync(taskLog);
				writeFileSync(taskLog, "r\n");
			} else {
				writeFileSync(taskLog, `${readFileSync(taskLog, "utf8")}SECRET_LOG_LINE_${i}\n`);
			}
		}
		const stillOpen = await t.host.root(async (ctx) => (await ctx.get(EmbassyStore, {})).openRuns({}, ctx), context);
		assert.ok(
			stillOpen.some((r) => r.agyConversationId === cid),
			"run must still be open while task-9.log is actively growing",
		);
		assert.deepEqual(await outcomesIn(session), [], "growing task log should extend inactivity past quietLimitMs");

		// Stop growing the log: quiet limit now triggers and never leaks log contents in the notice.
		const error = await onlyOutcomeIn(session);
		assert.match(error, /ERROR: the embassy gave up waiting/);
		assert.doesNotMatch(error, /SECRET_LOG_LINE/);
		await close();
	});

	it("does not extend inactivity for missing, stale, symlinked, or arbitrary external log paths", async () => {
		await start({ limits: { quietLimitMs: 1_000 } });
		const session = await makeSession("Stale Missing Task");
		const { peers, close } = await peersOf(session);

		// Case 1: Transcript names an arbitrary external log path + a symlinked task log pointing outside tasks/.
		const cidExternal = "conv-log-external";
		writeHookSession(cidExternal, "background");
		writeSummary(cidExternal, 1);
		const externalLog = join(dir, "external-growing.log");
		writeFileSync(externalLog, "start\n");
		const ownExternal = join(dir, "agy-home", "brain", cidExternal, ".system_generated");
		mkdirSync(join(ownExternal, "logs"), { recursive: true });
		mkdirSync(join(ownExternal, "tasks"), { recursive: true });
		symlinkSync(externalLog, join(ownExternal, "tasks", "task-1.log"));
		writeFileSync(
			join(ownExternal, "logs", "transcript_full.jsonl"),
			`${JSON.stringify({
				type: "GENERIC",
				created_at: new Date().toISOString(),
				content: `Created At: ${new Date().toISOString()}\nTool is running as a background task with task id: ${cidExternal}/task-1\nTask Description: long build\nTask logs are available at: file://${externalLog}`,
			})}\n`,
		);
		await peers.watch({ conversationId: cidExternal }, context);

		// Case 2: Known AGY task log exists with static size (mtime touched without growing -> stale).
		const cidStale = "conv-log-stale";
		writeHookSession(cidStale, "background");
		writeSummary(cidStale, 1);
		writeTasks(cidStale);
		const staleLog = join(dir, "agy-home", "brain", cidStale, ".system_generated", "tasks", "task-9.log");
		mkdirSync(join(dir, "agy-home", "brain", cidStale, ".system_generated", "tasks"), { recursive: true });
		writeFileSync(staleLog, "fixed-bytes\n");
		await peers.watch({ conversationId: cidStale }, context);

		const grower = setInterval(() => {
			try {
				writeFileSync(externalLog, `${readFileSync(externalLog, "utf8")}more\n`);
				const now = new Date();
				utimesSync(staleLog, now, now);
			} catch {
				// Test ending.
			}
		}, 150);
		try {
			await eventually("both non-growing runs gave up", async () => (await outcomesIn(session)).length === 2);
			const outcomes = await outcomesIn(session);
			assert.ok(outcomes.some((o) => o.includes(cidExternal) && /without a sign of life/.test(o)));
			assert.ok(outcomes.some((o) => o.includes(cidStale) && /without a sign of life/.test(o)));
		} finally {
			clearInterval(grower);
		}
		await close();
	});

	it("still reports cancellation promptly and once after a pending task log was growing", async () => {
		await start({ limits: { quietLimitMs: 2_000 } });
		const session = await makeSession("Cancel After Growth");
		const { peers, close } = await peersOf(session);
		const cid = "conv-log-cancel";
		const lastStep = new Date().toISOString();
		writeHookSession(cid, "background");
		writeSummary(cid, 1, lastStep);
		writeTasks(cid);
		const taskLog = join(dir, "agy-home", "brain", cid, ".system_generated", "tasks", "task-9.log");
		mkdirSync(join(dir, "agy-home", "brain", cid, ".system_generated", "tasks"), { recursive: true });
		writeFileSync(taskLog, "step 1\n");
		await peers.watch({ conversationId: cid }, context);

		await pause(300);
		writeFileSync(taskLog, "step 1\nstep 2\n");
		await pause(300);

		// Background task is canceled: AGY clears not_fully_idle without taking another turn.
		writeSummary(cid, 0, lastStep);
		const notice = await onlyOutcomeIn(session);
		assert.match(notice, /stopped without a final report/);
		assert.match(notice, /background task ended and agy took no further turn/);
		await close();
	});

	it("never lets growing task logs defeat the hard six-hour run cap", async () => {
		await start({ limits: { quietLimitMs: 1_200 } });
		const session = await makeSession("Hard Cap Growth");
		const cid = "conv-log-hardcap";
		writeHookSession(cid, "background");
		writeSummary(cid, 1);
		writeTasks(cid);
		const taskLog = join(dir, "agy-home", "brain", cid, ".system_generated", "tasks", "task-9.log");
		mkdirSync(join(dir, "agy-home", "brain", cid, ".system_generated", "tasks"), { recursive: true });
		writeFileSync(taskLog, "tick 0\n");

		// Open a run that started 7 hours ago (past the 6-hour hard cap) while its task log actively grows.
		await t.host.root(async (ctx) => {
			const watch = { roamSession: session, mode: "once" } as const;
			const startedAt = (epochNow() - 7 * 3_600_000) as ReturnType<typeof epochNow>;
			await (await ctx.get(EmbassyStore, {})).openRun(
				{ agyConversationId: cid, host: "shared", startedAt, watches: [watch] },
				ctx,
			);
		}, context);

		let tick = 1;
		const grower = setInterval(() => {
			try {
				writeFileSync(taskLog, `${readFileSync(taskLog, "utf8")}SECRET_HARDCAP_${tick++}\n`);
			} catch {
				// Test ending.
			}
		}, 100);
		try {
			const error = await onlyOutcomeIn(session);
			assert.match(error, /ERROR: the embassy gave up waiting[\s\S]*6 hours in total/);
			assert.doesNotMatch(error, /SECRET_HARDCAP_/);
		} finally {
			clearInterval(grower);
		}
	});

	it("prioritizes the 6-hour hard cap over inactivity when both limits hold on a stale run", async () => {
		await start({ limits: { quietLimitMs: 1_000 } });
		const session = await makeSession("Stale Hard Cap");
		const cid = "conv-stale-hardcap";
		const twoHoursAgo = Date.now() - 2 * 3_600_000;
		writeHookSession(cid, "background", twoHoursAgo);
		writeSummary(cid, 1, new Date(twoHoursAgo).toISOString());
		await t.host.root(async (ctx) => {
			const watch = { roamSession: session, mode: "once" } as const;
			const startedAt = (epochNow() - 7 * 3_600_000) as ReturnType<typeof epochNow>;
			await (await ctx.get(EmbassyStore, {})).openRun(
				{ agyConversationId: cid, host: "shared", startedAt, watches: [watch] },
				ctx,
			);
		}, context);
		const error = await onlyOutcomeIn(session);
		assert.match(error, /ERROR: the embassy gave up waiting[\s\S]*6 hours in total/);
		assert.doesNotMatch(error, /without a sign of life/);
	});

	it("still settles promptly when an ACP worker vanishes even while its task log continues growing", async () => {
		await start({ limits: { quietLimitMs: 5_000 } });
		const session = await makeSession("Vanished Growing");
		const { peers, close } = await peersOf(session);
		const { conversationId } = await peers.spawn({ prompt: "background task hangs", cwd: dir }, context);
		await eventually("background state", () => hookStatus(conversationId) === "background");
		const taskLog = join(dir, "agy-home", "brain", conversationId, ".system_generated", "tasks", "task-2.log");
		const grower = setInterval(() => {
			try {
				writeFileSync(taskLog, `${readFileSync(taskLog, "utf8")}still-writing\n`);
			} catch {
				// Test ending.
			}
		}, 100);
		try {
			await pause(250);
			process.kill(mockWorkerPid(), "SIGKILL");
			const notice = await onlyOutcomeIn(session);
			assert.match(notice, /stopped without a final report/);
			assert.match(notice, /exited/);
		} finally {
			clearInterval(grower);
			await close();
		}
	});

	it("caches pending task IDs in steady state, invalidates on transcript/message changes, rejects dot/symlinked AGY paths, and isolates transient discovery errors", async () => {
		const agyHome = join(dir, "agy-home");
		const cid = "conv-cache-check";
		writeTasks(cid);
		const tasksDir = join(agyHome, "brain", cid, ".system_generated", "tasks");
		mkdirSync(tasksDir, { recursive: true });
		const taskLog = join(tasksDir, "task-9.log");
		writeFileSync(taskLog, "line 1\n");

		let scans = 0;
		const cache = new PendingTaskLogCache({ onScan: () => scans++ });

		// 1. Initial read scans transcript once; steady-state sweeps while only task-9.log grows do 0 re-scans!
		const first = cache.readPendingLogs(cid, agyHome);
		assert.equal(scans, 1);
		assert.deepEqual(
			first.map((t) => t.name),
			["task-9"],
		);
		const initialSize = first[0]?.log?.size ?? 0;

		writeFileSync(taskLog, "line 1\nline 2 growing\n");
		const second = cache.readPendingLogs(cid, agyHome);
		assert.equal(scans, 1, "steady-state log growth must not re-read/re-parse transcript");
		assert.ok((second[0]?.log?.size ?? 0) > initialSize);

		// 2. Adding a completion notice invalidates the cache immediately and stops tracking task-9.
		writeFileSync(
			join(agyHome, "brain", cid, ".system_generated", "messages", "done.json"),
			JSON.stringify({
				sender: `${cid}/task-9`,
				timestamp: "2026-01-01T10:09:00Z",
				renderDetails: { messageTitle: "task-9 finished" },
			}),
		);
		const afterDone = cache.readPendingLogs(cid, agyHome);
		assert.equal(scans, 2, "new message file must invalidate cached pending task IDs");
		assert.deepEqual(afterDone, []);

		// 3. Canonical AGY path checks: reject dot components, symlinked leaf, and symlinked ancestor inside agyHome.
		assert.equal(statKnownTaskLog(".", "task-1", agyHome), undefined);
		assert.equal(statKnownTaskLog("..", "task-1", agyHome), undefined);
		assert.equal(statKnownTaskLog(".hidden", "task-1", agyHome), undefined);
		const outside = join(dir, "outside-dir");
		mkdirSync(outside, { recursive: true });
		const outsideLog = join(outside, "task-7.log");
		writeFileSync(outsideLog, "outside\n");
		// Symlinked ancestor (`tasks` -> `outside`)
		const symCid = "conv-sym-ancestor";
		mkdirSync(join(agyHome, "brain", symCid, ".system_generated"), { recursive: true });
		symlinkSync(outside, join(agyHome, "brain", symCid, ".system_generated", "tasks"));
		assert.equal(statKnownTaskLog(symCid, "task-7", agyHome), undefined);

		// 4. Transient discovery failure on one open run must not block another open run in the same sweep.
		await start({ limits: { quietLimitMs: 1_000 } });
		const session = await makeSession("Isolation Watcher");
		const brokenCid = "conv-broken-dir";
		const healthyCid = "conv-healthy-other";
		const brokenMsgDir = join(agyHome, "brain", brokenCid, ".system_generated", "messages");
		mkdirSync(brokenMsgDir, { recursive: true });
		writeHookSession(brokenCid, "background");
		writeSummary(brokenCid, 1);
		writeHookSession(healthyCid, "background");
		writeSummary(healthyCid, 1);
		await openShared(brokenCid, session, "once");
		await openShared(healthyCid, session, "once");
		// Make brokenCid's messages dir unreadable temporarily so discovery throws EACCES on brokenCid.
		chmodSync(brokenMsgDir, 0o000);
		try {
			await eventually("healthy run settled despite transient error on sibling run", async () =>
				(await outcomesIn(session)).some((m) => m.includes(healthyCid)),
			);
		} finally {
			chmodSync(brokenMsgDir, 0o700);
		}
	});
});
