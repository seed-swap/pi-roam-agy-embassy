// Phase 2 integration tests: AGY read-only discovery, AcpTransport hygiene, one-strike circuit breaker latching &
// persistence, real tmux TmuxTransport takeover (cold spawn + warm bracketed paste), idle-race promotion,
// worker tools, and zero-pin `@Gemini` mention routing in chat mode.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	BACKGROUND_CONTEXT as context,
	type Party,
	type PersonId,
	type Role,
	type SessionId,
	sessionOf,
	type ThingId,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner,
	type PagePerson,
	person,
	refused,
	TEST_MODEL_PROVIDER,
	type TestServer,
	type TestThings,
	testModelProvider,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { AcpTransport } from "../acp-transport.ts";
import {
	listAgyAgents,
	listAgyConversations,
	parseAgyAgentsOutput,
	readAgyConversation,
	searchAgyConversations,
} from "../agy-discovery.ts";
import { detectAcpRefusal, resolveActiveTransport } from "../circuit.ts";
import { EmbassyPeers, EmbassyStore } from "../contract.ts";

const execFileAsync = promisify(execFile);

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const MOCK_ACP = join(ROOT, "test", "mock-agy-acp.mjs");
const MOCK_AGENTS = join(ROOT, "test", "mock-agy-agents.mjs");
const MOCK_TUI = join(ROOT, "test", "mock-agy-tui.mjs");

let t: TestServer;
let store: TestThings;
let jan: PagePerson;
let tmpDir: string;
let embassyDir: string;
let agyHome: string;
let agyConfigDir: string;
let acpLog: string;
let acpRefuseFile: string;
let tmuxLog: string;
let tmuxSocket: string;

beforeEach(async () => {
	chmodSync(MOCK_ACP, 0o755);
	chmodSync(MOCK_AGENTS, 0o755);
	chmodSync(MOCK_TUI, 0o755);

	tmpDir = mkdtempSync(join(tmpdir(), "pi-roam-embassy-p2-"));
	embassyDir = join(tmpDir, "embassy");
	agyHome = join(tmpDir, "agy-home");
	agyConfigDir = join(tmpDir, "agy-config");
	acpLog = join(tmpDir, "acp.jsonl");
	acpRefuseFile = join(tmpDir, "acp.refuse");
	tmuxLog = join(tmpDir, "tmux.jsonl");
	tmuxSocket = `pi-roam-embassy-test-${process.pid}-${Date.now()}`;
	mkdirSync(embassyDir, { recursive: true, mode: 0o700 });
	mkdirSync(agyHome, { recursive: true, mode: 0o700 });
	mkdirSync(agyConfigDir, { recursive: true, mode: 0o700 });

	process.env.PI_ROAM_EMBASSY_DIR = embassyDir;
	process.env.PI_ROAM_AGY_HOME = agyHome;
	process.env.PI_ROAM_AGY_CONFIG_DIR = agyConfigDir;
	process.env.PI_ROAM_EMBASSY_ACP_CMD = process.execPath;
	process.env.PI_ROAM_EMBASSY_ACP_ARGS = JSON.stringify([MOCK_ACP]);
	process.env.PI_ROAM_EMBASSY_AGENTS_CMD = process.execPath;
	process.env.PI_ROAM_EMBASSY_AGENTS_ARGS = JSON.stringify([MOCK_AGENTS]);
	process.env.PI_ROAM_EMBASSY_TMUX_SOCKET = tmuxSocket;
	process.env.PI_ROAM_EMBASSY_TMUX_CMD = MOCK_TUI;
	process.env.PI_ROAM_EMBASSY_PROMOTE_MS = "300";
	process.env.PI_ROAM_EMBASSY_SUPERVISOR = JSON.stringify({ sweepMs: 50, restGraceMs: 200 });
	process.env.MOCK_ACP_LOG = acpLog;
	process.env.MOCK_ACP_REFUSE_FILE = acpRefuseFile;
	process.env.MOCK_ACP_TURN_MS = "80";
	process.env.MOCK_TMUX_LOG = tmuxLog;

	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	store = await thingsStore(t.host, context);
	jan = await owner(t, context);
});

afterEach(async () => {
	for (const key of [
		"PI_ROAM_EMBASSY_DIR",
		"PI_ROAM_AGY_HOME",
		"PI_ROAM_AGY_CONFIG_DIR",
		"PI_ROAM_EMBASSY_ACP_CMD",
		"PI_ROAM_EMBASSY_ACP_ARGS",
		"PI_ROAM_EMBASSY_AGENTS_CMD",
		"PI_ROAM_EMBASSY_AGENTS_ARGS",
		"PI_ROAM_EMBASSY_TMUX_SOCKET",
		"PI_ROAM_EMBASSY_TMUX_CMD",
		"PI_ROAM_EMBASSY_PROMOTE_MS",
		"PI_ROAM_EMBASSY_SUPERVISOR",
		"MOCK_ACP_LOG",
		"MOCK_ACP_REFUSE_FILE",
		"MOCK_ACP_TURN_MS",
		"MOCK_AGENTS_OUTPUT",
		"MOCK_TMUX_LOG",
	]) {
		delete process.env[key];
	}
	try {
		await execFileAsync("tmux", ["-L", tmuxSocket, "kill-server"]);
	} catch {
		// No tmux server running.
	}
	try {
		await t?.close(context);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

/** Creates a deterministic Pi Roam session under Pi. */
async function makeSession(name: string, shared = true): Promise<SessionId> {
	const model = ids.model("faux-1");
	const provider = await testModelProvider(
		t,
		{ workspace: store.pi, by: jan, script: ["Ok from Pi."], name: `Faux ${name}` },
		context,
	);
	const workspace = await t.host.root(async (ctx) => {
		const made = await makeWorkspace(
			await ctx.get(Things, {}),
			SessionWorkspace,
			{
				workspace: store.pi,
				name,
				input: { shared, model: { provider, model, thinking: "off" } },
				by: { kind: "person", person: jan.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	}, context);
	const agent = await agentOf(workspace);
	await until(
		store.madePending,
		(rows) => rows.every(({ thing }) => thing !== agent),
		within("session made", context),
	);
	return workspace;
}

/** Finds the session's agent thing id. */
async function agentOf(workspace: SessionId): Promise<ThingId> {
	const agent = (await store.placesIn(workspace, context)).find(({ kind }) => kind === AgentKind.name);
	assert.ok(agent);
	return agent.thing;
}

/** Grants `role` for `who` on `workspace` / `thing`. */
async function setRole(workspace: WorkspaceId, who: { person: PersonId }, role: Role, thing?: ThingId): Promise<void> {
	const party: Party = { kind: "person", person: who.person };
	await store.setRole(
		{
			workspace,
			thing,
			party,
			role,
			source: { kind: "person", person: jan.person },
			by: { kind: "person", person: jan.person },
		},
		context,
	);
}

/** Reads NDJSON lines from `filePath` if it exists. */
function readJsonl<T = Record<string, unknown>>(filePath: string): T[] {
	try {
		return readFileSync(filePath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as T);
	} catch {
		return [];
	}
}

/** Waits until the last prompt's outcome is settled; these mocks fire no hook, so the supervisor does it. */
async function settled(): Promise<void> {
	const deadline = Date.now() + 10_000;
	const open = () => t.host.root(async (ctx) => (await ctx.get(EmbassyStore, {})).openRuns({}, ctx), context);
	while ((await open()).length > 0) {
		if (Date.now() > deadline) assert.fail("a run stayed open");
		await new Promise((r) => setTimeout(r, 50));
	}
}

describe("agy-embassy Phase 2", () => {
	it("discovers, searches, and reads AGY conversations read-only without mutating AGY storage", () => {
		// Build a minimal AGY summary DB matching real `conversation_summaries.db` schema.
		const dbPath = join(agyHome, "conversation_summaries.db");
		{
			using db = new DatabaseSync(dbPath);
			db.exec(`
				CREATE TABLE conversation_summaries (
					conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL, preview TEXT NOT NULL,
					step_count INTEGER NOT NULL, last_modified_time TEXT NOT NULL, workspace_uris TEXT NOT NULL,
					status TEXT NOT NULL, not_fully_idle NUMERIC NOT NULL, killed NUMERIC NOT NULL, non_top_level NUMERIC NOT NULL
				);
				CREATE VIRTUAL TABLE conversations_fts USING fts5(
					conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED, chunk_last_step UNINDEXED,
					last_modified_time UNINDEXED, title, workspace, project, user_body, agent_body
				);
			`);
			db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
				"conv-alpha",
				"Alpha Build",
				"Fix the sapphire router",
				12,
				"2026-12-24 22:00:00+00:00",
				'["file:///home/robin/work/alpha"]',
				"CASCADE_RUN_STATUS_RUNNING",
				1,
				0,
				0,
			);
			db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
				"conv-beta",
				"Beta Notes",
				"Quiet archive",
				4,
				"2026-12-23 10:00:00+00:00",
				'["file:///home/robin/work/beta"]',
				"",
				0,
				0,
				0,
			);
			db.prepare(`INSERT INTO conversations_fts VALUES (?, 0, 1, 4, ?, ?, ?, '', ?, ?)`).run(
				"conv-alpha",
				"2026-12-24 22:00:00+00:00",
				"Alpha Build",
				"/home/robin/work/alpha",
				"Fix sapphire.router.ts",
				"Done updating sapphire router",
			);
		}

		// Write a transcript_full.jsonl fixture for `conv-alpha`.
		const logsDir = join(agyHome, "brain", "conv-alpha", ".system_generated", "logs");
		mkdirSync(logsDir, { recursive: true });
		writeFileSync(
			join(logsDir, "transcript_full.jsonl"),
			[
				{ type: "USER_INPUT", step_index: 1, content: "First question", created_at: "2026-12-24T22:00:01Z" },
				{ type: "TOOL_RESULT", step_index: 2, content: "ignored tool output" },
				{ type: "PLANNER_RESPONSE", step_index: 3, content: "First answer", created_at: "2026-12-24T22:00:02Z" },
				{ type: "USER_INPUT", step_index: 4, content: "Second question", created_at: "2026-12-24T22:00:03Z" },
				{ type: "PLANNER_RESPONSE", step_index: 5, content: "Second answer", created_at: "2026-12-24T22:00:04Z" },
			]
				.map((e) => JSON.stringify(e))
				.join("\n"),
		);

		const all = listAgyConversations({}, embassyDir, agyHome);
		assert.equal(all.length, 2);
		assert.equal(all[0]?.conversationId, "conv-alpha");
		assert.equal(all[0]?.status, "active");
		assert.deepEqual(all[0]?.workspaces, ["/home/robin/work/alpha"]);

		const activeOnly = listAgyConversations({ state: "active" }, embassyDir, agyHome);
		assert.deepEqual(
			activeOnly.map((c) => c.conversationId),
			["conv-alpha"],
		);

		// Punctuated query must not throw FTS syntax errors.
		const hits = searchAgyConversations({ query: "sapphire.router.ts" }, agyHome);
		assert.equal(hits.length, 1);
		assert.equal(hits[0]?.conversationId, "conv-alpha");

		// Chronological window pagination + path-traversal rejection.
		const latest = readAgyConversation({ conversationId: "conv-alpha", limit: 2 }, agyHome);
		assert.equal(latest.more, true);
		assert.deepEqual(
			latest.messages.map((m) => [m.stepIndex, m.role, m.content]),
			[
				[4, "user", "Second question"],
				[5, "assistant", "Second answer"],
			],
		);
		const older = readAgyConversation({ conversationId: "conv-alpha", before: 4, limit: 10 }, agyHome);
		assert.equal(older.more, false);
		assert.deepEqual(
			older.messages.map((m) => m.stepIndex),
			[1, 3],
		);
		assert.throws(() => readAgyConversation({ conversationId: "../etc/passwd" }, agyHome));

		// Circuit refusal detector & resolution unit checks.
		assert.ok(detectAcpRefusal("403 PERMISSION_DENIED: Terms of Service"));
		assert.equal(detectAcpRefusal("transient socket reset"), null);
		assert.equal(resolveActiveTransport({ acpDisabled: true, transportOverride: "acp" }), "tmux");
		assert.equal(resolveActiveTransport({ acpDisabled: false, transportOverride: "auto" }), "acp");
	});

	it("drives AcpTransport cleanly, trips the one-strike breaker on first 403, and falls back seamlessly to real TmuxTransport", async () => {
		const callerSession = await makeSession("Coordinator");
		const workerClient = await t.client({ kind: "worker", session: callerSession }, context);
		const ownerClient = await t.client(jan, context);
		try {
			const peers = await workerClient.get(EmbassyPeers, {}, context);
			const ownerPeers = await ownerClient.get(EmbassyPeers, {}, context);

			// 1. Primary path: call EmbassyPeers in a short-lived root() scope so the first remote handle is released
			// immediately (proving EmbassyCoordinator holds a facet-lifetime EmbassyStore, not a caller-scoped one!).
			const spawned = await workerClient.root(
				async (ctx) => (await ctx.get(EmbassyPeers, {})).spawn({ prompt: "Hello via ACP", cwd: tmpDir }, ctx),
				context,
			);
			assert.equal(spawned.transport, "acp");
			assert.equal(spawned.status, "started");
			assert.equal(spawned.watched, true);
			assert.equal(spawned.conversationId, "acp-mock-conv-1");

			// Bad cwd must reject cleanly without crashing the server.
			await assert.rejects(
				() => peers.spawn({ prompt: "Bad cwd", cwd: join(tmpDir, "does-not-exist") }, context),
				/does not exist/,
			);

			// Verify strict ACP hygiene: honest clientInfo, zero --agent, zero systemPrompt.append.
			const acpEvents = readJsonl<{
				event?: string;
				argv?: string[];
				method?: string;
				params?: Record<string, unknown>;
			}>(acpLog);
			const spawnEvt = acpEvents.find((e) => e.event === "spawned");
			assert.ok(spawnEvt?.argv?.includes("acp"));
			assert.ok(spawnEvt?.argv?.includes("--process-per-session"));
			assert.ok(spawnEvt?.argv?.includes("--dangerously-skip-permissions"));
			assert.ok(!spawnEvt?.argv?.includes("--agent"));
			const initEvt = acpEvents.find((e) => e.method === "initialize");
			assert.deepEqual(initEvt?.params?.clientInfo, { name: "pi-roam-embassy", version: "0.1.0" });

			// 2. Mid-turn steer + idle-race promotion: mark session active, send steer, then mark idle so guard promotes to resume.
			const sessionFile = join(embassyDir, "sessions", `${spawned.conversationId}.json`);
			writeFileSync(
				sessionFile,
				JSON.stringify({
					conversationId: spawned.conversationId,
					cwd: tmpDir,
					transcriptPath: "",
					modelName: "mock",
					status: "active",
					startedAt: Date.now(),
					updatedAt: Date.now(),
				}),
			);
			const midTurn = await peers.send(
				{ conversationId: spawned.conversationId, text: "Mid-turn steer note", mode: "steer", cwd: tmpDir },
				context,
			);
			assert.equal(midTurn.delivery, "queued_mid_turn");
			assert.equal(midTurn.transport, "hook_inbox");

			// Transition to idle before any hook claims the inbox item; idle-race guard should promote it to `session/prompt`.
			writeFileSync(
				sessionFile,
				JSON.stringify({
					conversationId: spawned.conversationId,
					cwd: tmpDir,
					transcriptPath: "",
					modelName: "mock",
					status: "idle",
					startedAt: Date.now(),
					updatedAt: Date.now(),
				}),
			);
			const promoDeadline = Date.now() + 5_000;
			while (Date.now() < promoDeadline) {
				const prompts = readJsonl<{ method?: string; params?: { prompt?: Array<{ text: string }> } }>(
					acpLog,
				).filter((e) => e.method === "session/prompt");
				if (prompts.some((p) => p.params?.prompt?.[0]?.text.includes("Mid-turn steer note"))) break;
				await new Promise((r) => setTimeout(r, 80));
			}
			const promotedPrompts = readJsonl<{ method?: string; params?: { prompt?: Array<{ text: string }> } }>(
				acpLog,
			).filter((e) => e.method === "session/prompt");
			assert.ok(promotedPrompts.some((p) => p.params?.prompt?.[0]?.text.includes("Mid-turn steer note")));

			// 3. One-strike circuit breaker: trigger a 403 refusal on ACP -> latches acpDisabled persistently!
			writeFileSync(acpRefuseFile, "refuse");
			await assert.rejects(
				() => peers.spawn({ prompt: "Should trip breaker", cwd: tmpDir }, context),
				/403|PERMISSION_DENIED/,
			);

			// Wait briefly for async onRefusal latch to flush state.json.
			const tripDeadline = Date.now() + 5_000;
			let status = await peers.status({}, context);
			while (!status.circuit.acpDisabled && Date.now() < tripDeadline) {
				await new Promise((r) => setTimeout(r, 50));
				status = await peers.status({}, context);
			}
			assert.equal(status.circuit.acpDisabled, true);
			assert.equal(status.activeTransport, "tmux");
			assert.match(status.circuit.reason ?? "", /403|PERMISSION_DENIED/);

			// Verify state.json persisted the latch on disk.
			const persisted = JSON.parse(readFileSync(join(embassyDir, "state.json"), "utf8"));
			assert.equal(persisted.circuit.acpDisabled, true);

			// Worker cannot reset the breaker; only owner can.
			await refused(peers.resetCircuit({}, context), "forbidden");

			// 4. Seamless fallback: next spawn routes automatically to REAL TmuxTransport!
			const tmuxSpawned = await peers.spawn({ prompt: 'Tmux cold spawn "ok"', cwd: tmpDir }, context);
			assert.equal(tmuxSpawned.transport, "tmux");
			assert.equal(tmuxSpawned.status, "started");
			assert.match(tmuxSpawned.conversationId, /^tmux-mock-conv-/);

			// Warm follow-up over the open tmux window uses bracketed paste and preserves multiline quotes & backticks.
			await settled();
			const followUp = await peers.send(
				{
					conversationId: tmuxSpawned.conversationId,
					text: 'Line 1 with "quotes" and `backticks`\nLine 2 multiline',
					cwd: tmpDir,
				},
				context,
			);
			assert.equal(followUp.delivery, "resumed");
			assert.equal(followUp.transport, "tmux");

			const pasteDeadline = Date.now() + 5_000;
			while (Date.now() < pasteDeadline) {
				const pasted = readJsonl<{ event?: string; text?: string }>(tmuxLog).filter((e) => e.event === "pasted");
				if (pasted.some((p) => p.text?.includes("Line 2 multiline"))) break;
				await new Promise((r) => setTimeout(r, 80));
			}
			const pastedEvents = readJsonl<{ event?: string; text?: string }>(tmuxLog).filter((e) => e.event === "pasted");
			assert.ok(
				pastedEvents.some(
					(p) =>
						p.text?.includes('"quotes"') &&
						p.text?.includes("`backticks`") &&
						p.text?.includes("Line 2 multiline"),
				),
				`expected multiline bracketed paste, got: ${JSON.stringify(pastedEvents)}`,
			);

			// Owner CAN reset the circuit breaker manually when ready, and ACP works again immediately without restart!
			rmSync(acpRefuseFile, { force: true });
			const reset = await ownerPeers.resetCircuit({}, context);
			assert.equal(reset.acpDisabled, false);
			const afterReset = await peers.spawn({ prompt: "Back on ACP after reset", cwd: tmpDir }, context);
			assert.equal(afterReset.transport, "acp");
			assert.equal(afterReset.status, "started");
		} finally {
			await workerClient.close(context);
			await ownerClient.close(context);
		}
	});

	it("routes @Gemini chat-mode mentions via the zero-pin worker observer and supports roam_send to: 'people'", async () => {
		const gemini = await person(t, { name: "Gemini" }, context);
		const room = await makeSession("Chat Room", true);
		await setRole(room, gemini, "participant", await agentOf(room));

		// Pre-bind route for `room` -> `acp-mock-conv-route` so `@Gemini` mention resumes it cleanly.
		await t.host.root(async (ctx) => {
			await (await ctx.get(EmbassyStore, {})).recordRoute(
				{ roamSession: room, agyConversationId: "acp-mock-conv-route" },
				ctx,
			);
		}, context);

		// Verify `roam_send` with `to: "people"` posts a real ChatEntry (wakes room) and does NOT bounce Gemini's own text.
		const issued = await t.host.root(async (ctx) => {
			return (await ctx.get(SignIns, {})).issue(
				{
					person: gemini.person,
					name: "Gemini",
					provider: "test",
					subject: gemini.person,
					label: "embassy",
					kind: "device",
				},
				ctx,
			);
		}, context);

		const chatSendRes = await fetch(`http://127.0.0.1:${t.port}/embassy/mcp`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${issued.token}` },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "roam_send",
					arguments: { session: room, text: "Hello humans from @Gemini in chat mode!", to: "people" },
				},
			}),
		});
		assert.equal(chatSendRes.status, 200);
		const chatSendBody = (await chatSendRes.json()) as {
			result: { isError?: boolean; content: Array<{ text: string }> };
		};
		assert.notEqual(chatSendBody.result.isError, true, chatSendBody.result.content[0]?.text);

		// Now Jan posts a human chat-mode message mentioning `@Gemini` in the already-awake `room`.
		const janClient = await t.client(jan, context);
		try {
			// Find room's main conversation via roam_list/summary or AgentConversation on conversation "1".
			const conv = await janClient.get(
				AgentConversation,
				{ session: room, conversation: ids.conversation("1") },
				context,
			);
			await conv.submit?.(
				{
					parts: ["Hey @Gemini can you check the build?"],
					whenBusy: "followUp",
					to: "people",
					requestId: "human-chat-1",
				},
				context,
			);
		} finally {
			await janClient.close(context);
		}

		// Wait for zero-pin worker observer -> EmbassyFeed -> AcpTransport session/load + session/prompt!
		const deadline = Date.now() + 8_000;
		while (Date.now() < deadline) {
			const prompts = readJsonl<{
				method?: string;
				params?: { sessionId?: string; prompt?: Array<{ text: string }> };
			}>(acpLog).filter((e) => e.method === "session/prompt");
			if (prompts.some((p) => p.params?.prompt?.[0]?.text.includes("Hey @Gemini can you check the build?"))) break;
			await new Promise((r) => setTimeout(r, 100));
		}

		const prompts = readJsonl<{ method?: string; params?: { sessionId?: string; prompt?: Array<{ text: string }> } }>(
			acpLog,
		).filter((e) => e.method === "session/prompt");
		assert.equal(
			prompts.length,
			1,
			`expected exactly 1 routed mention (Gemini's own chat message must not echo), got: ${JSON.stringify(prompts)}`,
		);
		assert.equal(prompts[0]?.params?.sessionId, "acp-mock-conv-route");
		assert.match(prompts[0]?.params?.prompt?.[0]?.text ?? "", /Hey @Gemini can you check the build\?/);
	});

	it("closes warm AGY processes on demand via EmbassyPeers.close and enforces the idle LRU warm cap", async () => {
		const callerSession = await makeSession("Closer");
		const workerClient = await t.client({ kind: "worker", session: callerSession }, context);
		try {
			const peers = await workerClient.get(EmbassyPeers, {}, context);
			const spawned = await peers.spawn({ prompt: "Warm check", cwd: tmpDir }, context);
			const stWarm = await peers.status({}, context);
			assert.ok(stWarm.warmConversations.includes(spawned.conversationId));

			const closed = await peers.close({ conversationId: spawned.conversationId }, context);
			assert.equal(closed.closed, true);
			assert.equal(closed.unwatched, 1);

			const stAfter = await peers.status({}, context);
			assert.ok(!stAfter.warmConversations.includes(spawned.conversationId));
			assert.equal(stAfter.watches.length, 0);

			// Closing again is a clean no-op.
			const closedAgain = await peers.close({ conversationId: spawned.conversationId }, context);
			assert.equal(closedAgain.closed, false);
			assert.equal(closedAgain.unwatched, 0);
		} finally {
			await workerClient.close(context);
		}

		// Unit check: AcpTransport enforces `maxWarmIdle: 2` by LRU-reaping the oldest idle worker.
		const acp = new AcpTransport({
			command: process.execPath,
			leadingArgs: [MOCK_ACP],
			maxWarmIdle: 2,
			containSlice: false,
			onRefusal: () => {},
		});
		try {
			for (const cid of ["lru-conv-1", "lru-conv-2", "lru-conv-3"]) {
				await acp.resume({ conversationId: cid, cwd: tmpDir, prompt: `Ping ${cid}` });
				const deadline = Date.now() + 5_000;
				while (acp.isBusy(cid) && Date.now() < deadline) {
					await new Promise((r) => setTimeout(r, 25));
				}
				await new Promise((r) => setTimeout(r, 15));
			}
			const warm = acp.warmConversations();
			assert.equal(warm.length, 2, `expected 2 warm idle workers, got: ${JSON.stringify(warm)}`);
			assert.ok(!warm.includes("lru-conv-1"), "oldest idle worker should have been LRU-reaped");
			assert.ok(warm.includes("lru-conv-2"));
			assert.ok(warm.includes("lru-conv-3"));
		} finally {
			await acp.shutdown();
		}
	});

	it("discovers available custom agents and routes --agent spawns and cold-resumes strictly via TmuxTransport", async () => {
		// Unit checks on `agy agents` parser (header, deduplication, empty message, flag-like token rejection).
		assert.deepEqual(parseAgyAgentsOutput("Available agents:\ncode-reviewer\nws-helper\ncode-reviewer\n--evil\n"), [
			"code-reviewer",
			"ws-helper",
		]);
		assert.deepEqual(parseAgyAgentsOutput("No custom agents found.\n"), []);

		// Create global (`code-reviewer.md`) and workspace (`.agents/agents/ws-helper/agent.md`) fixtures.
		const globalAgentsDir = join(agyConfigDir, "agents");
		mkdirSync(globalAgentsDir, { recursive: true });
		writeFileSync(
			join(globalAgentsDir, "code-reviewer.md"),
			[
				"---",
				"name: code-reviewer",
				"description: >-",
				"  Review proposed changes for",
				"  concrete defects.",
				"mainAgent: true",
				"---",
				"# Review",
			].join("\n"),
		);
		const repoDir = join(tmpDir, "repo");
		const nestedDir = join(repoDir, "packages", "sub");
		mkdirSync(join(repoDir, ".git"), { recursive: true });
		mkdirSync(join(repoDir, ".agents", "agents", "ws-helper"), { recursive: true });
		mkdirSync(nestedDir, { recursive: true });
		writeFileSync(
			join(repoDir, ".agents", "agents", "ws-helper", "agent.md"),
			'---\nname: ws-helper\ndescription: "Workspace helper"\n---\nHelp.\n',
		);
		process.env.MOCK_AGENTS_OUTPUT = "Available agents:\nws-helper\ncode-reviewer\nplugin-only\n";

		// Direct discovery from nested subdirectory finds workspace ancestor, global, and unknown-scope agents.
		const discovered = await listAgyAgents({
			cwd: nestedDir,
			command: process.execPath,
			leadingArgs: [MOCK_AGENTS],
			agyHome,
			configDir: agyConfigDir,
		});
		assert.deepEqual(
			discovered.map((a) => ({ name: a.name, scope: a.scope, description: a.description })),
			[
				{ name: "ws-helper", scope: "workspace", description: "Workspace helper" },
				{ name: "code-reviewer", scope: "global", description: "Review proposed changes for concrete defects." },
				{ name: "plugin-only", scope: "unknown", description: undefined },
			],
		);

		// Defense-in-depth: AcpTransport must refuse `--agent` even if invoked directly.
		const directAcp = new AcpTransport({
			command: process.execPath,
			leadingArgs: [MOCK_ACP],
			containSlice: false,
			onRefusal: () => {},
		});
		try {
			await assert.rejects(
				() => directAcp.spawn({ cwd: tmpDir, prompt: "No", agent: "code-reviewer" }),
				/refusing --agent on ACP/,
			);
			await assert.rejects(
				() => directAcp.resume({ conversationId: "c1", cwd: tmpDir, prompt: "No", agent: "code-reviewer" }),
				/refusing --agent on ACP/,
			);
		} finally {
			await directAcp.shutdown();
		}

		// End-to-end via EmbassyPeers while ACP is healthy (`activeTransport === "acp"`).
		const callerSession = await makeSession("Agent Caller");
		const workerClient = await t.client({ kind: "worker", session: callerSession }, context);
		try {
			const peers = await workerClient.get(EmbassyPeers, {}, context);
			assert.equal((await peers.status({}, context)).activeTransport, "acp");

			const agents = await peers.agents({ cwd: nestedDir }, context);
			assert.deepEqual(
				agents.map((a) => a.name),
				["ws-helper", "code-reviewer", "plugin-only"],
			);

			// Refused paths: unknown agent and invalid flag-like agent name both fail without launching anything.
			await refused(peers.spawn({ prompt: "Bad agent", cwd: nestedDir, agent: "nonexistent" }, context), "invalid");
			await assert.rejects(() =>
				peers.spawn({ prompt: "Flag injection", cwd: nestedDir, agent: "--danger" }, context),
			);
			assert.equal(readJsonl(tmuxLog).length, 0);
			assert.equal(readJsonl(acpLog).length, 0);

			// Accepted path: `spawn({ agent: "ws-helper" })` routes strictly to TmuxTransport with `--agent`.
			const spawned = await peers.spawn({ prompt: "Review this diff", cwd: nestedDir, agent: "ws-helper" }, context);
			assert.equal(spawned.transport, "tmux");
			assert.equal(spawned.agent, "ws-helper");
			assert.equal(spawned.watched, true);
			assert.equal(readJsonl(acpLog).length, 0, "ACP must never be invoked for --agent spawns");

			const firstLaunch = readJsonl<{ event?: string; argv?: string[]; cwd?: string }>(tmuxLog).find(
				(e) => e.event === "launch",
			);
			assert.ok(firstLaunch?.argv);
			const agentFlagAt = firstLaunch.argv.indexOf("--agent");
			assert.ok(agentFlagAt >= 0 && firstLaunch.argv[agentFlagAt + 1] === "ws-helper");

			// Verify state.json persisted the custom agent binding, and prototype keys like "constructor" return null.
			const persisted = JSON.parse(readFileSync(join(embassyDir, "state.json"), "utf8"));
			assert.equal(persisted.conversationAgents?.[spawned.conversationId], "ws-helper");
			const protoLookup = await t.host.root(
				async (ctx) => (await ctx.get(EmbassyStore, {})).agentOf({ agyConversationId: "constructor" }, ctx),
				context,
			);
			assert.equal(protoLookup, null);

			// Close the warm tmux window, then cold-resume via `send` WITHOUT passing `cwd`:
			// must stay on TmuxTransport with `--agent ws-helper` AND preserve the original workspace `cwd`!
			const closed = await peers.close({ conversationId: spawned.conversationId }, context);
			assert.equal(closed.closed, true);

			await settled();
			const resumed = await peers.send(
				{ conversationId: spawned.conversationId, text: "Follow-up after close" },
				context,
			);
			assert.equal(resumed.delivery, "resumed");
			assert.equal(resumed.transport, "tmux");
			assert.equal(readJsonl(acpLog).length, 0, "ACP must never be used to cold-resume a --agent conversation");

			// Wait briefly for the second mock TUI launch to write its event.
			const launchDeadline = Date.now() + 5_000;
			while (Date.now() < launchDeadline) {
				const launches = readJsonl<{ event?: string; argv?: string[]; cwd?: string }>(tmuxLog).filter(
					(e) => e.event === "launch",
				);
				if (launches.length >= 2) break;
				await new Promise((r) => setTimeout(r, 50));
			}
			const launches = readJsonl<{ event?: string; argv?: string[]; cwd?: string }>(tmuxLog).filter(
				(e) => e.event === "launch",
			);
			assert.equal(launches.length, 2);
			const secondArgv = launches[1]?.argv ?? [];
			assert.equal(secondArgv[secondArgv.indexOf("--agent") + 1], "ws-helper");
			assert.equal(secondArgv[secondArgv.indexOf("--conversation") + 1], spawned.conversationId);
			assert.equal(launches[1]?.cwd, nestedDir);

			// Default spawns without `agent` still use pure ACP with zero `--agent` flag.
			const defaultSpawn = await peers.spawn({ prompt: "Normal ACP spawn", cwd: nestedDir }, context);
			assert.equal(defaultSpawn.transport, "acp");
			assert.equal(defaultSpawn.agent, undefined);
		} finally {
			await workerClient.close(context);
		}
	});
});
