// End-to-end tests of the Antigravity Embassy plugin against a real Pi Roam test server:
// Streamable HTTP MCP auth & protocol, zero-wake list/search/read, Private enforcement,
// roam_send + _meta routing, and the AGY lifecycle hook waking sleeping Pi Roam sessions.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { makeWorkspace, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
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
import { EmbassyStore, TURNS_MAX } from "../contract.ts";

const execFileAsync = promisify(execFile);

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HOOK_SCRIPT = join(ROOT, "hooks", "agy-embassy-hook.mjs");

let t: TestServer;
let store: TestThings;
let jan: PagePerson;
let embassyDir: string;

beforeEach(async () => {
	embassyDir = mkdtempSync(join(tmpdir(), "pi-roam-embassy-test-"));
	process.env.PI_ROAM_EMBASSY_DIR = embassyDir;
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	store = await thingsStore(t.host, context);
	jan = await owner(t, context);
});

afterEach(async () => {
	delete process.env.PI_ROAM_EMBASSY_DIR;
	try {
		await t?.close(context);
	} finally {
		rmSync(embassyDir, { recursive: true, force: true });
	}
});

/** Issues a real revocable Pi Roam Bearer token for `who`. */
async function bearerTokenFor(who: { person: PersonId }, name: string): Promise<{ token: string; signIn: string }> {
	return t.host.root(async (ctx) => {
		const signIns = await ctx.get(SignIns, {});
		return signIns.issue(
			{
				person: who.person,
				name,
				provider: "test",
				subject: who.person,
				label: "agy-embassy-test",
				kind: "device",
			},
			ctx,
		);
	}, context);
}

/** Creates a session under Pi with a deterministic test model provider. */
async function makeSession(
	name: string,
	options: { shared?: boolean; script?: readonly string[] } = {},
): Promise<SessionId> {
	const model = ids.model("faux-1");
	const provider = await testModelProvider(
		t,
		{ workspace: store.pi, by: jan, script: options.script ?? ["Roger from Pi Roam."], name: `Faux ${name}` },
		context,
	);
	const workspace = await t.host.root(async (ctx) => {
		const made = await makeWorkspace(
			await ctx.get(Things, {}),
			SessionWorkspace,
			{
				workspace: store.pi,
				name,
				input: {
					shared: options.shared ?? true,
					model: { provider, model, thinking: "off" },
				},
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

/** Grants or revokes `role` for `who` on `workspace` (optionally scoped to `thing`). */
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

/** Returns currently running worker session ids without starting any worker. */
async function runningWorkers(): Promise<string[]> {
	const runtime = await t.host.registry(ServerRuntime, context);
	const runner = await runtime.value.runner(context);
	assert.ok(runner);
	return Object.keys(runner.state());
}

/** Sends a JSON-RPC request to `/embassy/mcp` with `token`. */
async function mcpPost(token: string | undefined, body: unknown) {
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (token !== undefined) headers.Authorization = `Bearer ${token}`;
	const res = await fetch(`http://127.0.0.1:${t.port}/embassy/mcp`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
	const text = await res.text();
	let json: unknown = null;
	if (text) {
		try {
			json = JSON.parse(text);
		} catch {
			json = null;
		}
	}
	return { status: res.status, text, json: json as Record<string, unknown> | null };
}

/** Calls one MCP tool and returns the parsed JSON text payload or error flag. */
async function mcpCall(
	token: string,
	name: string,
	args: Record<string, unknown>,
	meta?: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; data: unknown }> {
	const res = await mcpPost(token, {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
	});
	assert.equal(res.status, 200);
	const result = (res.json as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
	const text = result.content[0]!.text;
	let data: unknown = null;
	if (!result.isError) data = JSON.parse(text);
	return { isError: result.isError === true, text, data };
}

/** Runs `hooks/agy-embassy-hook.mjs` with `stdinPayload` and isolated env config. */
async function runHook(
	stdinPayload: Record<string, unknown>,
	env: Record<string, string>,
): Promise<Record<string, unknown>> {
	const child = execFileAsync(process.execPath, [HOOK_SCRIPT], {
		env: { ...process.env, ...env },
		timeout: 15_000,
	});
	child.child.stdin?.end(JSON.stringify(stdinPayload));
	const { stdout } = await child;
	return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

describe("agy-embassy Phase 1", () => {
	it("enforces Bearer Person auth, revocation, and Streamable HTTP MCP protocol", async () => {
		const gemini = await person(t, { name: "Gemini" }, context);
		const { token, signIn } = await bearerTokenFor(gemini, "Gemini");

		// Unauthenticated requests are rejected by Chord before reaching the route.
		const unauth = await mcpPost(undefined, { jsonrpc: "2.0", id: 1, method: "ping" });
		assert.equal(unauth.status, 401);

		const init = await mcpPost(token, {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-11-25" },
		});
		assert.equal(init.status, 200);
		const initResult = (init.json as { result: { serverInfo: { name: string }; protocolVersion: string } }).result;
		assert.equal(initResult.serverInfo.name, "pi-roam-embassy");
		assert.equal(initResult.protocolVersion, "2025-11-25");

		const notif = await mcpPost(token, { jsonrpc: "2.0", method: "notifications/initialized", params: {} });
		assert.equal(notif.status, 202);
		assert.equal(notif.text, "");

		const getRes = await fetch(`http://127.0.0.1:${t.port}/embassy/mcp`, {
			method: "GET",
			headers: { Authorization: `Bearer ${token}` },
		});
		assert.equal(getRes.status, 405);

		const delRes = await fetch(`http://127.0.0.1:${t.port}/embassy/mcp`, {
			method: "DELETE",
			headers: { Authorization: `Bearer ${token}` },
		});
		assert.equal(delRes.status, 204);

		const listed = await mcpPost(token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
		assert.equal(listed.status, 200);
		const toolNames = (listed.json as { result: { tools: Array<{ name: string }> } }).result.tools.map((x) => x.name);
		assert.deepEqual(toolNames, ["roam_list", "roam_search", "roam_read", "roam_send", "roam_inbox", "roam_join"]);

		// Revoking Gemini's sign-in immediately invalidates the MCP Bearer token.
		await t.host.root(async (ctx) => {
			await (await ctx.get(SignIns, {})).revoke({ person: gemini.person, signIn: signIn as never }, ctx);
		}, context);
		const afterRevoke = await mcpPost(token, { jsonrpc: "2.0", id: 3, method: "ping" });
		assert.equal(afterRevoke.status, 401);
	});

	it("lists, searches, and reads sleeping sessions with zero worker wakes while hiding Private sessions", async () => {
		const gemini = await person(t, { name: "Gemini", in: [store.pi], role: "viewer" }, context);
		const { token } = await bearerTokenFor(gemini, "Gemini");

		const visible = await makeSession("Public Workshop", { shared: true });
		const secret = await makeSession("Private Diary", { shared: false });

		// Seed SearchIndex via SearchFeed-equivalent SQLite inserts? Instead, run one real turn on neither:
		// verify zero wakes first, then verify roam_list hides Private and shows Public Workshop as sleeping.
		const listed = await mcpCall(token, "roam_list", {});
		assert.equal(listed.isError, false);
		const listData = listed.data as { sessions: Array<{ session: string; title: string; workerState: string }> };
		assert.equal(listData.sessions.length, 1);
		assert.equal(listData.sessions[0]?.session, visible);
		assert.equal(listData.sessions[0]?.title, "Public Workshop");
		assert.equal(listData.sessions[0]?.workerState, "sleeping");

		// Reading a Private session is refused without waking any worker.
		const deniedRead = await mcpCall(token, "roam_read", { session: secret, limit: 10 });
		assert.equal(deniedRead.isError, true);
		assert.match(deniedRead.text, /no read access|forbidden/i);

		// Reading a visible empty sleeping session succeeds from the index without waking a worker.
		const okRead = await mcpCall(token, "roam_read", { session: visible, limit: 10 });
		assert.equal(okRead.isError, false);
		const readData = okRead.data as { source: string; messages: unknown[]; place: { title: string } };
		assert.equal(readData.source, "index");
		assert.equal(readData.place.title, "Public Workshop");
		assert.deepEqual(readData.messages, []);

		// Searching wakes zero workers.
		const searchRes = await mcpCall(token, "roam_search", { query: "nothing-here", limit: 5 });
		assert.equal(searchRes.isError, false);

		// Sending as viewer-only (no `send` tick) is refused and still wakes zero workers.
		const deniedSend = await mcpCall(token, "roam_send", { session: visible, text: "Hello?" });
		assert.equal(deniedSend.isError, true);
		assert.match(deniedSend.text, /missing "send" access/i);

		assert.deepEqual(await runningWorkers(), [], "list, search, index read, and refused send woke no workers");
	});

	it("sends messages with _meta auto-routing, reads indexed messages back, and drains inbox atomically", async () => {
		const gemini = await person(t, { name: "Gemini" }, context);
		const { token } = await bearerTokenFor(gemini, "Gemini");

		const target = await makeSession("Embassy Target", {
			shared: false,
			script: ["Acknowledged by Embassy Target: cobalt-owl"],
		});
		const bystander = await makeSession("Sleeping Bystander", { shared: true });
		await setRole(target, gemini, "participant", await agentOf(target));

		const sent = await mcpCall(
			token,
			"roam_send",
			{ session: target, text: "Ping from Gemini: cobalt-question" },
			{ "antigravity.google/conversation_id": "conv-meta-123" },
		);
		assert.equal(sent.isError, false);
		const sentData = sent.data as { sent: boolean; agyConversationId: string };
		assert.equal(sentData.sent, true);
		assert.equal(sentData.agyConversationId, "conv-meta-123");

		// Only target woke; bystander remained asleep.
		assert.deepEqual(await runningWorkers(), [target]);

		// Route was automatically captured from MCP _meta.
		const route = await t.host.root(
			async (ctx) => (await ctx.get(EmbassyStore, {})).routeOf({ roamSession: target }, ctx),
			context,
		);
		assert.equal(route?.agyConversationId, "conv-meta-123");

		// Wait until target finishes and the search indexer commits both messages to search.sqlite.
		const deadline = Date.now() + 20_000;
		let readMessages: Array<{ role: string; text: string }> = [];
		while (Date.now() < deadline) {
			const res = await mcpCall(token, "roam_read", { session: target, limit: 10 });
			assert.equal(res.isError, false);
			readMessages = (res.data as { messages: Array<{ role: string; text: string }> }).messages;
			if (readMessages.some((m) => m.text.includes("cobalt-owl"))) break;
			await new Promise((r) => setTimeout(r, 150));
		}
		assert.ok(readMessages.some((m) => m.role === "user" && m.text.includes("cobalt-question")));
		assert.ok(readMessages.some((m) => m.role === "assistant" && m.text.includes("cobalt-owl")));

		// Search finds the indexed answer via roam_search.
		const found = await mcpCall(token, "roam_search", { query: "cobalt-owl", limit: 5 });
		assert.equal(found.isError, false);
		const hits = (found.data as { hits: Array<{ session: string }> }).hits;
		assert.equal(hits.length, 1);
		assert.equal(hits[0]?.session, target);
		assert.ok(!hits.some((h) => h.session === bystander));

		// Enqueue inbox items and drain atomically via roam_inbox using _meta conversation id.
		await t.host.root(async (ctx) => {
			const s = await ctx.get(EmbassyStore, {});
			await s.enqueueInbox(
				{
					agyConversationId: "conv-meta-123",
					fromSession: target,
					fromName: "Embassy Target",
					text: "Hey Gemini mid-turn!",
					mode: "steer",
				},
				ctx,
			);
		}, context);

		const peek = await mcpCall(token, "roam_inbox", {}, { "antigravity.google/conversation_id": "conv-meta-123" });
		assert.equal((peek.data as { messages: unknown[] }).messages.length, 1);
		const acked = await mcpCall(
			token,
			"roam_inbox",
			{ ack: true },
			{ "antigravity.google/conversation_id": "conv-meta-123" },
		);
		assert.equal((acked.data as { messages: unknown[] }).messages.length, 1);
		const empty = await mcpCall(token, "roam_inbox", {}, { "antigravity.google/conversation_id": "conv-meta-123" });
		assert.equal((empty.data as { messages: unknown[] }).messages.length, 0);

		// Unauthorized person (no read access to Private `target`) cannot read or destructively ack its inbox message.
		const bystanderPerson = await person(t, { name: "Bystander", in: [store.pi], role: "viewer" }, context);
		const bystanderAuth = await bearerTokenFor(bystanderPerson, "Bystander");
		await t.host.root(async (ctx) => {
			await (await ctx.get(EmbassyStore, {})).enqueueInbox(
				{
					agyConversationId: "conv-meta-123",
					fromSession: target,
					fromName: "Private Target",
					text: "Top secret mid-turn steer",
					mode: "steer",
				},
				ctx,
			);
		}, context);
		const bystanderInbox = await mcpCall(bystanderAuth.token, "roam_inbox", {
			agyConversationId: "conv-meta-123",
			ack: true,
		});
		assert.equal(bystanderInbox.isError, false);
		assert.equal((bystanderInbox.data as { messages: unknown[] }).messages.length, 0);
		// Gemini (who DOES have read access to `target`) still sees the untouched message!
		const geminiInbox = await mcpCall(token, "roam_inbox", {
			agyConversationId: "conv-meta-123",
			ack: true,
		});
		assert.equal((geminiInbox.data as { messages: unknown[] }).messages.length, 1);
	});

	it("runs AGY lifecycle hooks end-to-end: SessionStart, PreInvocation steer, Stop continue, and waking sleeping Pi Roam session", async () => {
		const gemini = await person(t, { name: "Gemini" }, context);
		const { token } = await bearerTokenFor(gemini, "Gemini");

		const sleepingTarget = await makeSession("Sleeping Watcher", {
			shared: false,
			script: ["Woke up and saw Gemini response!"],
		});
		await setRole(sleepingTarget, gemini, "participant", await agentOf(sleepingTarget));
		assert.deepEqual(await runningWorkers(), [], "target starts asleep");

		const agyCid = "conv-wake-456";
		await t.host.root(async (ctx) => {
			await (await ctx.get(EmbassyStore, {})).watch(
				{ agyConversationId: agyCid, roamSession: sleepingTarget, mode: "once" },
				ctx,
			);
		}, context);

		const hookEnv = {
			PI_ROAM_EMBASSY_DIR: embassyDir,
			PI_ROAM_EMBASSY_URL: `http://127.0.0.1:${t.port}`,
			PI_ROAM_EMBASSY_TOKEN: token,
		};

		// 1. SessionStart writes session metadata file.
		const startOut = await runHook(
			{ hookEventName: "SessionStart", conversationId: agyCid, cwd: "/tmp/proj", transcriptPath: "" },
			hookEnv,
		);
		assert.deepEqual(startOut, {});
		const sessionMeta = JSON.parse(readFileSync(join(embassyDir, "sessions", `${agyCid}.json`), "utf8"));
		assert.equal(sessionMeta.status, "active");

		// 2. PreInvocation mid-turn injects queued `steer` message and leaves `followUp` for Stop/next turn.
		await t.host.root(async (ctx) => {
			const s = await ctx.get(EmbassyStore, {});
			await s.enqueueInbox(
				{
					agyConversationId: agyCid,
					fromSession: sleepingTarget,
					fromName: "Watcher",
					text: "Steer now!",
					mode: "steer",
				},
				ctx,
			);
			await s.enqueueInbox(
				{
					agyConversationId: agyCid,
					fromSession: sleepingTarget,
					fromName: "Watcher",
					text: "Late follow-up!",
					mode: "followUp",
				},
				ctx,
			);
		}, context);

		const preOut = await runHook(
			{ hookEventName: "PreInvocation", conversationId: agyCid, invocationNum: 1 },
			hookEnv,
		);
		const injected = (preOut.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]?.systemMessage
			.systemMessage;
		assert.match(injected ?? "", /Steer now!/);
		assert.doesNotMatch(injected ?? "", /Late follow-up!/);

		// 3. Stop catches the late-arriving followUp and returns decision: "continue".
		const stopCont = await runHook(
			{
				hookEventName: "Stop",
				conversationId: agyCid,
				terminationReason: "NO_TOOL_CALL",
				fullyIdle: true,
				continuationActive: false,
			},
			hookEnv,
		);
		assert.equal(stopCont.decision, "continue");
		assert.match(String(stopCont.reason), /Late follow-up!/);

		// 4. Final Stop extracts PLANNER_RESPONSE from transcript_full.jsonl and wakes the sleeping Pi Roam session.
		const transcriptPath = join(embassyDir, "transcript_full.jsonl");
		writeFileSync(
			transcriptPath,
			`${JSON.stringify({ type: "USER_INPUT", step_index: 0, content: "Hi Gemini" })}\n${JSON.stringify({
				type: "PLANNER_RESPONSE",
				step_index: 4,
				content: "Final answer from Gemini: golden-heron",
			})}\n`,
		);
		const finalStop = await runHook(
			{
				hookEventName: "Stop",
				conversationId: agyCid,
				terminationReason: "NO_TOOL_CALL",
				fullyIdle: true,
				continuationActive: true,
				transcriptPath,
			},
			hookEnv,
		);
		assert.equal(finalStop.decision, undefined);
		const idleMeta = JSON.parse(readFileSync(join(embassyDir, "sessions", `${agyCid}.json`), "utf8"));
		assert.equal(idleMeta.status, "idle");

		// 4b. Turn 2 PreInvocation flips session status back to "active" so Turn 2+ mid-turn steering works!
		await runHook({ hookEventName: "PreInvocation", conversationId: agyCid, invocationNum: 0 }, hookEnv);
		const turn2Meta = JSON.parse(readFileSync(join(embassyDir, "sessions", `${agyCid}.json`), "utf8"));
		assert.equal(turn2Meta.status, "active");

		// Wait until the detached delivery wakes the sleeping worker and finishes answering Gemini's turn.
		const liveAnswers = await t.host.root(async (ctx) => {
			const deadline = Date.now() + 20_000;
			while (Date.now() < deadline) {
				const workers = await runningWorkers();
				if (workers.includes(sleepingTarget)) {
					const control = await ctx.get(SessionControl, { session: sleepingTarget });
					const ans = await control.answer({ entries: 10 }, ctx);
					if (ans.state === "idle" && ans.answers.length > 0) return ans;
				}
				await new Promise((r) => setTimeout(r, 150));
			}
			const control = await ctx.get(SessionControl, { session: sleepingTarget });
			return control.answer({ entries: 10 }, ctx);
		}, context);
		assert.deepEqual(await runningWorkers(), [sleepingTarget]);
		assert.ok(
			liveAnswers.answers.some((a) => a.text.includes("Woke up and saw Gemini response!")),
			`expected woken answer, got: ${JSON.stringify(liveAnswers)}`,
		);

		// Wait briefly for `markDelivered` to drop the `once` watch after delivery.
		const watchDeadline = Date.now() + 5_000;
		let remaining = await t.host.root(
			async (ctx) => (await ctx.get(EmbassyStore, {})).listWatches({ agyConversationId: agyCid }, ctx),
			context,
		);
		while (remaining.length > 0 && Date.now() < watchDeadline) {
			await new Promise((r) => setTimeout(r, 100));
			remaining = await t.host.root(
				async (ctx) => (await ctx.get(EmbassyStore, {})).listWatches({ agyConversationId: agyCid }, ctx),
				context,
			);
		}
		assert.equal(remaining.length, 0);

		// 5. Anti-loop TURNS_MAX cap stops automated pings even across repeated `once` watches (not just `every_turn`).
		await t.host.root(async (ctx) => {
			const s = await ctx.get(EmbassyStore, {});
			for (let i = 0; i < TURNS_MAX; i++) {
				const w = await s.watch({ agyConversationId: agyCid, roamSession: sleepingTarget, mode: "once" }, ctx);
				await s.markDelivered({ watchId: w.id }, ctx);
			}
			// Re-watching `once` after TURNS_MAX deliveries must NOT reset the persistent pair turn counter!
			await s.watch({ agyConversationId: agyCid, roamSession: sleepingTarget, mode: "once" }, ctx);
		}, context);

		const cappedRes = await fetch(`http://127.0.0.1:${t.port}/embassy/agy/turn-ended`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
			body: JSON.stringify({
				conversationId: agyCid,
				stepIndex: 99,
				terminationReason: "NO_TOOL_CALL",
				finalResponse: "Loop message",
			}),
		});
		assert.equal(cappedRes.status, 200);
		const cappedJson = (await cappedRes.json()) as { delivered: number; skippedCapped: number };
		assert.equal(cappedJson.delivered, 0);
		assert.equal(cappedJson.skippedCapped, 1);
	});

	it("redeems Pi Roam invite links via roam_join under the caller's existing Person and reports person in roam_list", async () => {
		const invitedSession = await makeSession("Invited Only", { shared: true, script: ["Welcome aboard!"] });
		const gemini = await person(t, { name: "Gemini" }, context);
		const { token } = await bearerTokenFor(gemini, "Gemini");

		// Before joining, roam_list reports Gemini's exact PersonId + name and hides the unshared session.
		const before = await mcpCall(token, "roam_list", {});
		assert.equal(before.isError, false);
		const beforeData = before.data as {
			person: string;
			personName: string;
			totalAccessible: number;
		};
		assert.equal(beforeData.person, gemini.person);
		assert.equal(beforeData.personName, "Gemini");
		assert.equal(beforeData.totalAccessible, 0);

		// Create a one-use Participant invite link for the session and pass it as a full URL with #fragment.
		const invite = await store.createInvite(
			{ workspace: invitedSession, role: "participant", uses: 1, by: { kind: "person", person: jan.person } },
			context,
		);
		const joined = await mcpCall(token, "roam_join", {
			invite: `https://roam.example/_pi-roam/invite/#${invite.link}`,
		});
		assert.equal(joined.isError, false, joined.text);
		const joinedData = joined.data as { joined: boolean; person: string; workspace: string };
		assert.equal(joinedData.joined, true);
		assert.equal(joinedData.person, gemini.person);
		assert.equal(joinedData.workspace, invitedSession);

		// Immediately visible in roam_list and readable via roam_read with zero worker wakes.
		const after = await mcpCall(token, "roam_list", {});
		const afterData = after.data as { totalAccessible: number; sessions: Array<{ session: string }> };
		assert.equal(afterData.totalAccessible, 1);
		assert.equal(afterData.sessions[0]?.session, invitedSession);

		// Re-redeeming the spent one-use link fails cleanly without leaking the token.
		const replay = await mcpCall(token, "roam_join", { invite: invite.link });
		assert.equal(replay.isError, true);
		assert.match(replay.text, /refused \(invalid\)/);
		assert.doesNotMatch(replay.text, new RegExp(invite.link.split(".")[1] ?? "NEVER"));
	});
});
