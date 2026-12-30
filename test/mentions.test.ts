// Vent #10 tests: `@Gemini` mention provenance (human vs agent vs assistant reply), code/quotation exclusion,
// Gemini/Embassy loop suppression, per-commit deduplication, per-session serialization, cross-session isolation,
// custom one-off agent route protection, close route clearing, and failure recovery.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	AssistantEntry,
	BACKGROUND_CONTEXT as context,
	type Party,
	type PersonId,
	type Role,
	type SessionId,
	sessionOf,
	type ThingId,
	until,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { INPUT_ENTRY, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { AgentConversation, AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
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
import type { ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { EmbassyFeed, EmbassyPeers, EmbassyStore } from "../contract.ts";
import { EMBASSY_AUTHOR, WAKE_PREFIX } from "../delivery.ts";
import { hasGeminiMention } from "../mentions.ts";
import { extractMentionCandidate } from "../worker.ts";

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
let tmuxLog: string;
let tmuxSocket: string;

beforeEach(async () => {
	chmodSync(MOCK_ACP, 0o755);
	chmodSync(MOCK_AGENTS, 0o755);
	chmodSync(MOCK_TUI, 0o755);

	tmpDir = mkdtempSync(join(tmpdir(), "pi-roam-embassy-mentions-"));
	embassyDir = join(tmpDir, "embassy");
	agyHome = join(tmpDir, "agy-home");
	agyConfigDir = join(tmpDir, "agy-config");
	acpLog = join(tmpDir, "acp.jsonl");
	tmuxLog = join(tmpDir, "tmux.jsonl");
	tmuxSocket = `pi-roam-mentions-${process.pid}-${Date.now()}`;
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
	process.env.PI_ROAM_EMBASSY_PROMOTE_MS = "250";
	process.env.PI_ROAM_EMBASSY_SUPERVISOR = JSON.stringify({ sweepMs: 50, restGraceMs: 250 });
	process.env.MOCK_ACP_LOG = acpLog;
	process.env.MOCK_ACP_TURN_MS = "80";
	process.env.MOCK_ACP_UNIQUE_IDS = "1";
	process.env.MOCK_TMUX_LOG = tmuxLog;
	process.env.MOCK_AGENTS_OUTPUT = "Available agents:\ncode-reviewer\n";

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
		"MOCK_ACP_TURN_MS",
		"MOCK_ACP_NEW_MS",
		"MOCK_ACP_UNIQUE_IDS",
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

/** Creates a deterministic Pi Roam session whose agent replies with `script`. */
async function makeSession(name: string, script: readonly string[] = ["Noted."]): Promise<SessionId> {
	const model = ids.model("faux-1");
	const provider = await testModelProvider(t, { workspace: store.pi, by: jan, script, name: `Faux ${name}` }, context);
	const workspace = await t.host.root(async (ctx) => {
		const made = await makeWorkspace(
			await ctx.get(Things, {}),
			SessionWorkspace,
			{
				workspace: store.pi,
				name,
				input: { shared: true, model: { provider, model, thinking: "off" } },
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

/** Reads NDJSON events from `filePath`. */
function readJsonl<T = Record<string, unknown>>(filePath: string): T[] {
	try {
		return readFileSync(filePath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as T);
	} catch {
		return [];
	}
}

/** Reads every ACP `session/prompt` recorded so far. */
function acpPrompts(): Array<{ sessionId: string; text: string }> {
	return readJsonl<{ method?: string; params?: { sessionId?: string; prompt?: Array<{ text: string }> } }>(acpLog)
		.filter((e) => e.method === "session/prompt")
		.map((e) => ({
			sessionId: e.params?.sessionId ?? "",
			text: e.params?.prompt?.[0]?.text ?? "",
		}));
}

/** Counts ACP `session/new` calls recorded so far. */
function acpSpawns(): number {
	return readJsonl<{ method?: string }>(acpLog).filter((e) => e.method === "session/new").length;
}

/** Waits `ms`. */
function pause(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

/** Waits until `check` holds, or fails with `what`. */
async function eventually(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 15_000;
	while (!(await check())) {
		if (Date.now() > deadline) assert.fail(`${what} didn't happen`);
		await pause(80);
	}
}

/** Waits until all open runs settle. */
async function settled(): Promise<void> {
	await eventually("open runs settled", async () => {
		const runs = await t.host.root(async (ctx) => (await ctx.get(EmbassyStore, {})).openRuns({}, ctx), context);
		return runs.length === 0;
	});
}

describe("agy-embassy Vent #10 mention routing", () => {
	it("applies exact human vs agent Markdown code and quotation rules in hasGeminiMention", () => {
		// Human: anywhere outside code and quotations.
		assert.equal(hasGeminiMention("Hey @Gemini please check", "human"), true);
		assert.equal(hasGeminiMention("Don't forget @Gemini, it's ready!", "human"), true);
		assert.equal(hasGeminiMention('Avoid `"` and ask @Gemini about `"`', "human"), true);
		assert.equal(hasGeminiMention("Ignore `@Gemini` in code, @Gemini please help", "human"), true);
		assert.equal(hasGeminiMention('"@Gemini" in double quotes', "human"), false);
		assert.equal(hasGeminiMention("'@Gemini' in single quotes", "human"), false);
		assert.equal(hasGeminiMention("'don't wake @Gemini here'", "human"), false);
		assert.equal(hasGeminiMention("“@Gemini” and ‘@Gemini’ and «@Gemini»", "human"), false);
		assert.equal(hasGeminiMention("`@Gemini` and `` @Gemini ``", "human"), false);
		assert.equal(hasGeminiMention("```ts\n@Gemini\n```", "human"), false);
		assert.equal(hasGeminiMention("~~~\n@Gemini\n~~~", "human"), false);
		assert.equal(hasGeminiMention("> @Gemini quoted line", "human"), false);
		assert.equal(hasGeminiMention("    @Gemini indented code", "human"), false);
		assert.equal(hasGeminiMention("mail@gemini.com and @gemini.com", "human"), false);

		// Agent: only at start of a line outside code and quotations.
		assert.equal(hasGeminiMention("@Gemini please review", "agent"), true);
		assert.equal(hasGeminiMention("Summary done.\n@Gemini: take a look", "agent"), true);
		assert.equal(hasGeminiMention("  @Gemini small indent ok", "agent"), true);
		assert.equal(hasGeminiMention("Plain embedded @Gemini in report", "agent"), false);
		assert.equal(hasGeminiMention("- @Gemini bulleted report item", "agent"), false);
		assert.equal(hasGeminiMention("`tag` @Gemini after inline code", "agent"), false);
		assert.equal(hasGeminiMention('"@Gemini" at line start', "agent"), false);
		assert.equal(hasGeminiMention('"multi-line\n@Gemini inside quote"', "agent"), false);
		assert.equal(hasGeminiMention("`\n@Gemini inside code span\n`", "agent"), false);
		assert.equal(hasGeminiMention("> @Gemini in blockquote", "agent"), false);
		assert.equal(hasGeminiMention("    @Gemini in 4-space code block", "agent"), false);
	});

	it("concatenates assistant text verbatim without inventing boundaries and rejects subagent/conversation inputs", () => {
		const mkAssistant = (parts: Array<{ type: "text"; text: string }>): EntryRecord =>
			({
				id: 1 as EntryId,
				conversationId: 1 as ConversationId,
				kind: AssistantEntry.kind,
				data: null,
				model: [
					{
						role: "assistant",
						content: parts,
						api: "test",
						provider: "test",
						model: "faux-1",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					},
				],
			}) as unknown as EntryRecord;

		// Split text parts mid-sentence must NOT invent a newline before `@Gemini`.
		const splitEmbedded = extractMentionCandidate(
			mkAssistant([
				{ type: "text", text: "Report mentions " },
				{ type: "text", text: "@Gemini mid-sentence." },
			]),
		);
		assert.equal(splitEmbedded?.text, "Report mentions @Gemini mid-sentence.");
		assert.equal(hasGeminiMention(splitEmbedded!.text, "agent"), false);

		// Split quoted text must NOT invent a paragraph break that defeats quote masking.
		const splitQuoted = extractMentionCandidate(
			mkAssistant([
				{ type: "text", text: '"quoted ' },
				{ type: "text", text: '@Gemini"' },
			]),
		);
		assert.equal(splitQuoted?.text, '"quoted @Gemini"');
		assert.equal(hasGeminiMention(splitQuoted!.text, "agent"), false);
		assert.equal(hasGeminiMention(splitQuoted!.text, "human"), false);

		// Genuine newline inside split parts still matches as a deliberate line-leading call.
		const genuineNewline = extractMentionCandidate(
			mkAssistant([
				{ type: "text", text: "Summary done.\n" },
				{ type: "text", text: "@Gemini please check." },
			]),
		);
		assert.equal(genuineNewline?.text, "Summary done.\n@Gemini please check.");
		assert.equal(hasGeminiMention(genuineNewline!.text, "agent"), true);

		// Helper building a real `INPUT_ENTRY` using Roam's `inputDraft`.
		const mkInput = (author: Parameters<typeof inputDraft>[0], text: string): EntryRecord => {
			const draft = inputDraft(author, text, []);
			return {
				id: 2 as EntryId,
				conversationId: 1 as ConversationId,
				kind: INPUT_ENTRY,
				data: draft.entry.data,
				model: [{ role: "user", content: draft.content, timestamp: Date.now() }],
			} as unknown as EntryRecord;
		};

		// Subagent outcome carrier and internal conversation delegation/assignment inputs are rejected.
		assert.equal(
			extractMentionCandidate(
				mkInput(
					{ kind: "subagent", conversation: ids.conversation("2"), name: "Helper", outcome: "answered" },
					"@Gemini from subagent carrier",
				),
			),
			null,
		);
		assert.equal(
			extractMentionCandidate(
				mkInput(
					{ kind: "conversation", conversation: ids.conversation("1"), name: "Main", main: true },
					"@Gemini delegated task",
				),
			),
			null,
		);
		assert.equal(extractMentionCandidate(mkInput(EMBASSY_AUTHOR, "@Gemini notice")), null);

		// Real cross-session agent and human inputs are preserved with exact provenance.
		const peerAgent = extractMentionCandidate(
			mkInput({ kind: "agent", session: ids.session("peer"), name: "Peer" }, "@Gemini peer call"),
		);
		assert.equal(peerAgent?.authorIsPerson, false);
		assert.equal(peerAgent?.text, "@Gemini peer call");

		const personId = ids.person("jan");
		const human = extractMentionCandidate(mkInput({ kind: "person", person: personId, name: "Jan" }, "Hey @Gemini"));
		assert.equal(human?.authorIsPerson, true);
		assert.equal(human?.authorPerson, personId);
	});

	it("ignores subagent conversation commits, carrier/delegation inputs, and renamed Gemini via stable provenance", async () => {
		// Give the subagent its own scripted provider that commits a line-leading `@Gemini` reply on its non-main
		// conversation and delivers that text back to main via a `subagent` carrier INPUT_ENTRY.
		const subProvider = await testModelProvider(
			t,
			{
				workspace: store.pi,
				by: jan,
				script: ["@Gemini subagent reply on non-main conversation"],
				name: "Faux Subagent",
			},
			context,
		);
		const spawnCode = `return await tools.pi__subagents__tools__spawn(${JSON.stringify({
			name: "helper",
			task: "@Gemini subagent assignment",
			model: { provider: subProvider, model: "faux-1", thinking: "off" },
		})});`;
		const session = await makeSession("Subagent & Provenance", [
			callAnswer("codemode", { code: spawnCode }),
			"Main spawned helper.",
			"Main saw helper report.",
			"Done.",
		]);

		await t.host.root(async (ctx) => {
			await (await ctx.get(EmbassyStore, {})).recordRoute(
				{ roamSession: session, agyConversationId: "conv-sub-check" },
				ctx,
			);
		}, context);

		// 1. Trigger main -> subagent spawn -> subagent commit on conv 2 -> subagent carrier back to main -> main finishes.
		//    Also send direct `subagent` carrier and `conversation` delegation inputs to main.
		await t.host.root(async (ctx) => {
			const control = await ctx.get(SessionControl, { session });
			await control.send(
				{
					text: "Delegate work to helper",
					author: { kind: "person", person: jan.person, name: "Jan" },
					requestId: "run-subagent-1",
					whenBusy: "followUp",
				},
				ctx,
			);
			await control.send(
				{
					text: "@Gemini direct subagent carrier test",
					author: { kind: "subagent", conversation: ids.conversation("2"), name: "Helper", outcome: "answered" },
					requestId: "carrier-1",
					whenBusy: "followUp",
				},
				ctx,
			);
			await control.send(
				{
					text: "@Gemini direct conversation delegation test",
					author: { kind: "conversation", conversation: ids.conversation("1"), name: "Main", main: true },
					requestId: "delegation-1",
					whenBusy: "followUp",
				},
				ctx,
			);
		}, context);

		// Verify the real subagent conversation actually ran and committed its line-leading `@Gemini` reply on a
		// non-main conversation, AND main received its carrier report and returned to idle!
		const agentThing = await agentOf(session);
		const helperConv = await t.host.root(async (ctx) => {
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: agentThing });
			const { rows } = await until(
				agent.conversations,
				(list) => list.rows.some((s) => s.name === "helper"),
				within("helper spawned", ctx),
			);
			return rows.find((s) => s.name === "helper")!.conversation;
		}, context);
		assert.notEqual(helperConv, ids.conversation("1"));
		await eventually("subagent conversation committed its reply and main went idle", async () => {
			const [mainAns, subAns] = await t.host.root(async (ctx) => {
				const control = await ctx.get(SessionControl, { session });
				return [
					await control.answer({ entries: 20 }, ctx),
					await control.answer({ conversation: helperConv, entries: 10 }, ctx),
				] as const;
			}, context);
			return (
				mainAns.state === "idle" &&
				subAns.state === "idle" &&
				subAns.answers.some((a) => a.text.includes("@Gemini subagent reply on non-main conversation")) &&
				mainAns.answers.some((a) => a.text.includes("Main saw helper report."))
			);
		});

		// 2. Renamed Gemini person (display name "Starlight", NOT "Gemini"):
		//    a) BEFORE any Stop callback, authenticated MCP `roam_send` (both chat and agent) must NOT echo back.
		const renamedGemini = await person(t, { name: "Starlight" }, context);
		await setRole(session, renamedGemini, "participant", await agentOf(session));
		const issued = await t.host.root(
			async (ctx) =>
				(await ctx.get(SignIns, {})).issue(
					{
						person: renamedGemini.person,
						name: "Starlight",
						provider: "test",
						subject: renamedGemini.person,
						label: "embassy",
						kind: "device",
					},
					ctx,
				),
			context,
		);
		for (const [idx, to] of (["people", "agent"] as const).entries()) {
			const res = await fetch(`http://127.0.0.1:${t.port}/embassy/mcp`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${issued.token}` },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: idx + 1,
					method: "tools/call",
					params: { name: "roam_send", arguments: { session, text: `@Gemini renamed mcp ${to}`, to } },
				}),
			});
			assert.equal(res.status, 200);
		}

		//    b) AFTER Stop callback learns stable `geminiPerson`, direct posts from "Starlight" outside MCP must NOT route.
		const cb = await fetch(`http://127.0.0.1:${t.port}/embassy/agy/turn-ended`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${issued.token}` },
			body: JSON.stringify({
				conversationId: "conv-learn-starlight",
				stepIndex: 1,
				terminationReason: "NO_TOOL_CALL",
				finalResponse: "Learned",
			}),
		});
		assert.equal(cb.status, 200);

		const starlightClient = await t.client(renamedGemini, context);
		try {
			const conv = await starlightClient.get(
				AgentConversation,
				{ session, conversation: ids.conversation("1") },
				context,
			);
			await conv.submit?.(
				{
					parts: ["@Gemini direct post from known renamed Gemini"],
					whenBusy: "followUp",
					to: "people",
					requestId: "starlight-direct-1",
				},
				context,
			);
		} finally {
			await starlightClient.close(context);
		}

		await pause(800);
		assert.deepEqual(acpPrompts(), [], `unexpected mention routed: ${JSON.stringify(acpPrompts())}`);
	});

	it("distinguishes human vs agent/assistant provenance and ignores code, quotations, Gemini replies, and Embassy notices", async () => {
		// Script the session agent's replies:
		// 1. Embedded report mention (must NOT trigger)
		// 2. Quoted and fenced-code line-leading examples (must NOT trigger)
		// 3. Deliberate line-leading call outside code and quotations (MUST trigger)
		const session = await makeSession("Provenance Room", [
			"Report: plain embedded @Gemini mention in prose should not wake AGY.",
			'Examples:\n"@Gemini quoted"\n> @Gemini blockquoted\n```md\n@Gemini fenced\n```\n`@Gemini` inline code',
			"Handing this over.\n@Gemini please review the provenance fix.",
			"Done.",
		]);

		// Pre-bind route so any triggered mention targets a known conversation cleanly.
		await t.host.root(async (ctx) => {
			await (await ctx.get(EmbassyStore, {})).recordRoute(
				{ roamSession: session, agyConversationId: "conv-prov" },
				ctx,
			);
		}, context);

		const janClient = await t.client(jan, context);
		try {
			const conv = await janClient.get(AgentConversation, { session, conversation: ids.conversation("1") }, context);

			// Human messages with quoted / code-only mentions must NOT trigger.
			for (const [i, text] of [
				'Keep "@Gemini" in double quotes out of routing.',
				"Keep '@Gemini' in single quotes out of routing.",
				"Keep “@Gemini” in curly quotes out of routing.",
				"Keep `@Gemini` in inline code out of routing.",
				"```\n@Gemini inside fenced code\n```",
				"~~~\n@Gemini inside tilde fence\n~~~",
				"> @Gemini inside blockquote",
			].entries()) {
				await conv.submit?.(
					{ parts: [text], whenBusy: "followUp", to: "people", requestId: `human-ignored-${i}` },
					context,
				);
			}

			// Agent-authored INPUT_ENTRY (cross-session agent) with embedded mention must NOT trigger.
			await t.host.root(async (ctx) => {
				const control = await ctx.get(SessionControl, { session });
				await control.send(
					{
						text: "Status report mentioning @Gemini mid-sentence.",
						author: { kind: "agent", session, name: "Peer Agent" },
						requestId: "agent-embedded-1",
						whenBusy: "followUp",
					},
					ctx,
				);
				// Embassy notice with line-leading @Gemini must NEVER trigger.
				await control.send(
					{
						text: `${WAKE_PREFIX}turn finished — conversation conv-prov]\n\n@Gemini echoing a line-leading mention`,
						author: EMBASSY_AUTHOR,
						requestId: "embassy-notice-1",
						whenBusy: "followUp",
					},
					ctx,
				);
			}, context);

			// Wait for the session agent to commit its 2 non-triggering replies (for the 2 inputs above).
			await eventually("first two assistant replies committed", async () => {
				const ans = await t.host.root(
					async (ctx) => (await ctx.get(SessionControl, { session })).answer({ entries: 20 }, ctx),
					context,
				);
				return ans.state === "idle" && ans.answers.length >= 2;
			});

			// Gemini's own reply in chat mode (even line-leading) must NEVER trigger.
			const gemini = await person(t, { name: "Gemini" }, context);
			await setRole(session, gemini, "participant", await agentOf(session));
			const issued = await t.host.root(
				async (ctx) =>
					(await ctx.get(SignIns, {})).issue(
						{
							person: gemini.person,
							name: "Gemini",
							provider: "test",
							subject: gemini.person,
							label: "embassy",
							kind: "device",
						},
						ctx,
					),
				context,
			);
			const geminiSend = await fetch(`http://127.0.0.1:${t.port}/embassy/mcp`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${issued.token}` },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "roam_send", arguments: { session, text: "@Gemini self-mention", to: "people" } },
				}),
			});
			assert.equal(geminiSend.status, 200);

			// Pause briefly to ensure none of the ignored inputs, assistant reports, Embassy notices, or Gemini messages routed.
			await pause(800);
			assert.deepEqual(acpPrompts(), [], `unexpected mention routed: ${JSON.stringify(acpPrompts())}`);

			// 1. Real user mention (with apostrophes around it, mid-sentence outside code/quotes) MUST route.
			await conv.submit?.(
				{
					parts: ["Don't forget @Gemini, it's ready for review!"],
					whenBusy: "followUp",
					to: "people",
					requestId: "human-real-1",
				},
				context,
			);
			await eventually("real user mention routed", () =>
				acpPrompts().some((p) => p.text.includes("Don't forget @Gemini, it's ready for review!")),
			);
			assert.equal(acpPrompts().length, 1);

			// 2. Session agent's own committed reply with line-leading @Gemini MUST route!
			await settled();
			await conv.submit?.(
				{
					parts: ["Please ask Gemini to review now."],
					whenBusy: "followUp",
					to: "agent",
					requestId: "trigger-assistant-3",
				},
				context,
			);
			await eventually("assistant line-leading call routed", () =>
				acpPrompts().some((p) => p.text.includes("@Gemini please review the provenance fix.")),
			);
			assert.equal(acpPrompts().length, 2);
			assert.equal(acpPrompts()[1]?.sessionId, "conv-prov");

			// 3. Cross-session agent INPUT_ENTRY with line-leading @Gemini MUST route (unlike embedded mid-sentence).
			await settled();
			await t.host.root(async (ctx) => {
				const control = await ctx.get(SessionControl, { session });
				await control.send(
					{
						text: "Follow-up from peer.\n@Gemini please verify cross-session agent call.",
						author: { kind: "agent", session, name: "Peer Agent" },
						requestId: "agent-line-leading-1",
						whenBusy: "followUp",
					},
					ctx,
				);
			}, context);
			await eventually("agent input line-leading call routed", () =>
				acpPrompts().some((p) => p.text.includes("@Gemini please verify cross-session agent call.")),
			);
			assert.equal(acpPrompts().length, 3);

			// 4. Human INPUT_ENTRY (sent to agent) with mid-sentence @Gemini outside code/quotes MUST route.
			await settled();
			await conv.submit?.(
				{
					parts: ["Also let @Gemini know we finished."],
					whenBusy: "followUp",
					to: "agent",
					requestId: "human-input-real-1",
				},
				context,
			);
			await eventually("human input mention routed", () =>
				acpPrompts().some((p) => p.text.includes("Also let @Gemini know we finished.")),
			);
			assert.equal(acpPrompts().length, 4);
		} finally {
			await janClient.close(context);
		}
	});

	it("deduplicates duplicate/parallel observations, serializes quick mentions in a session missing a route, isolates different sessions, and recovers from failure", async () => {
		const sessionA = await makeSession("Session A");
		const sessionB = await makeSession("Session B");
		const clientA = await t.client({ kind: "worker", session: sessionA }, context);
		const clientB = await t.client({ kind: "worker", session: sessionB }, context);
		try {
			const feedA = await clientA.get(EmbassyFeed, {}, context);
			const feedB = await clientB.get(EmbassyFeed, {}, context);

			// 1. Failure on first attempt (bad cwd) must not poison the per-session serializer or leave a bogus route.
			await assert.rejects(
				() =>
					feedA.committed(
						{
							conversation: ids.conversation("1"),
							entryId: 100,
							kind: "chat",
							authorName: "Jan",
							authorIsPerson: true,
							text: "@Gemini bad cwd test",
							cwd: join(tmpDir, "missing-dir"),
						},
						context,
					),
				/does not exist/,
			);
			const routeAfterFail = await t.host.root(
				async (ctx) => (await ctx.get(EmbassyStore, {})).routeOf({ roamSession: sessionA }, ctx),
				context,
			);
			assert.equal(routeAfterFail, null);

			// 2. Duplicate parallel observations of the SAME entry + a second quick distinct entry in sessionA (missing a route),
			//    plus a concurrent mention in sessionB (cross-session isolation).
			const [dup1, dup2, quickSecond, otherSession] = await Promise.all([
				feedA.committed(
					{
						conversation: ids.conversation("1"),
						entryId: 101,
						kind: "chat",
						authorName: "Jan",
						authorIsPerson: true,
						text: "@Gemini first quick mention in A",
						cwd: tmpDir,
					},
					context,
				),
				feedA.committed(
					{
						conversation: ids.conversation("1"),
						entryId: 101,
						kind: "chat",
						authorName: "Jan",
						authorIsPerson: true,
						text: "@Gemini first quick mention in A",
						cwd: tmpDir,
					},
					context,
				),
				feedA.committed(
					{
						conversation: ids.conversation("1"),
						entryId: 102,
						kind: "chat",
						authorName: "Jan",
						authorIsPerson: true,
						text: "@Gemini second quick mention in A",
						cwd: tmpDir,
					},
					context,
				),
				feedB.committed(
					{
						conversation: ids.conversation("1"),
						entryId: 101,
						kind: "chat",
						authorName: "Jan",
						authorIsPerson: true,
						text: "@Gemini isolated mention in B",
						cwd: tmpDir,
					},
					context,
				),
			]);

			// Exactly one of the duplicate parallel observations routed.
			assert.equal([dup1.routed, dup2.routed].filter(Boolean).length, 1);
			const convA = dup1.conversationId ?? dup2.conversationId;
			assert.ok(convA);

			// The second quick mention in sessionA serialized onto the SAME conversation (never spawned a second one for A).
			assert.equal(quickSecond.routed, true);
			assert.equal(quickSecond.conversationId, convA);

			// Session B got its own isolated conversation.
			assert.equal(otherSession.routed, true);
			assert.ok(otherSession.conversationId);
			assert.notEqual(otherSession.conversationId, convA);
			assert.equal(acpSpawns(), 2, "expected 1 spawn for sessionA and 1 spawn for sessionB");

			// Sequential replay of entry 101 in sessionA routes at most once.
			const replay = await feedA.committed(
				{
					conversation: ids.conversation("1"),
					entryId: 101,
					kind: "chat",
					authorName: "Jan",
					authorIsPerson: true,
					text: "@Gemini first quick mention in A",
					cwd: tmpDir,
				},
				context,
			);
			assert.equal(replay.routed, false);

			// Persisted routed commit survives in state.json.
			const persisted = JSON.parse(readFileSync(join(embassyDir, "state.json"), "utf8")) as {
				routedCommits?: string[];
			};
			assert.ok(persisted.routedCommits?.includes(`${sessionA}:1:101`));
		} finally {
			await clientA.close(context);
			await clientB.close(context);
		}
	});

	it("keeps custom one-off agents from hijacking mention routes and clears mention routes on close without blocking explicit resume", async () => {
		const session = await makeSession("Review Room");
		const workerClient = await t.client({ kind: "worker", session }, context);
		try {
			const peers = await workerClient.get(EmbassyPeers, {}, context);
			const feed = await workerClient.get(EmbassyFeed, {}, context);

			// 1. Spawn a default conversation -> becomes the session's mention route.
			const main = await peers.spawn({ prompt: "Main thread", cwd: tmpDir }, context);
			assert.equal(main.transport, "acp");
			const route1 = await t.host.root(
				async (ctx) => (await ctx.get(EmbassyStore, {})).routeOf({ roamSession: session }, ctx),
				context,
			);
			assert.equal(route1?.agyConversationId, main.conversationId);

			// 2. Spawn a custom one-off reviewer (`agent: "code-reviewer"`) and send a follow-up to it:
			//    NEITHER may hijack the session's mention route!
			const reviewer = await peers.spawn({ prompt: "Review PR", cwd: tmpDir, agent: "code-reviewer" }, context);
			assert.equal(reviewer.transport, "tmux");
			const routeAfterReviewerSpawn = await t.host.root(
				async (ctx) => (await ctx.get(EmbassyStore, {})).routeOf({ roamSession: session }, ctx),
				context,
			);
			assert.equal(routeAfterReviewerSpawn?.agyConversationId, main.conversationId);

			await settled();
			await peers.send({ conversationId: reviewer.conversationId, text: "Check line 42", cwd: tmpDir }, context);
			const routeAfterReviewerSend = await t.host.root(
				async (ctx) => (await ctx.get(EmbassyStore, {})).routeOf({ roamSession: session }, ctx),
				context,
			);
			assert.equal(routeAfterReviewerSend?.agyConversationId, main.conversationId);

			// A mention still routes to `main`, NOT `reviewer`.
			await settled();
			const routed = await feed.committed(
				{
					conversation: ids.conversation("1"),
					entryId: 201,
					kind: "chat",
					authorName: "Jan",
					authorIsPerson: true,
					text: "@Gemini check the main thread",
					cwd: tmpDir,
				},
				context,
			);
			assert.equal(routed.routed, true);
			assert.equal(routed.conversationId, main.conversationId);

			// 3. Closing `main` clears its mention routes (without erasing transcript history or blocking explicit resume).
			const logsDir = join(agyHome, "brain", main.conversationId, ".system_generated", "logs");
			mkdirSync(logsDir, { recursive: true });
			writeFileSync(
				join(logsDir, "transcript_full.jsonl"),
				`${JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, content: "Kept history", created_at: "2026-12-26T00:00:00Z" })}\n`,
			);

			const closed = await peers.close({ conversationId: main.conversationId }, context);
			assert.equal(closed.closed, true);

			const routeAfterClose = await t.host.root(
				async (ctx) => (await ctx.get(EmbassyStore, {})).routeOf({ roamSession: session }, ctx),
				context,
			);
			assert.equal(routeAfterClose, null);

			// History is untouched.
			const readBack = await peers.read({ conversationId: main.conversationId }, context);
			assert.equal(readBack.messages[0]?.content, "Kept history");

			// A mention after close starts a fresh conversation instead of waking the closed one.
			const freshMention = await feed.committed(
				{
					conversation: ids.conversation("1"),
					entryId: 202,
					kind: "chat",
					authorName: "Jan",
					authorIsPerson: true,
					text: "@Gemini start fresh after close",
					cwd: tmpDir,
				},
				context,
			);
			assert.equal(freshMention.routed, true);
			assert.notEqual(freshMention.conversationId, main.conversationId);

			// Explicit `send` to the closed conversation still resumes it cleanly!
			await settled();
			const explicitResume = await peers.send(
				{ conversationId: main.conversationId, text: "Explicitly resuming closed conv", cwd: tmpDir },
				context,
			);
			assert.equal(explicitResume.delivery, "resumed");
			assert.equal(explicitResume.conversationId, main.conversationId);
		} finally {
			await workerClient.close(context);
		}
	});

	it("preserves dedupe on post-dispatch cancellation, avoids recording pre-dispatch cancellation, and stops queued work on shutdown", async () => {
		const session = await makeSession("Lifecycle Room");
		const workerClient = await t.client({ kind: "worker", session }, context);
		try {
			const feed = await workerClient.get(EmbassyFeed, {}, context);

			// 1. Pre-dispatch cancellation: caller already aborted before dispatch -> nothing sent and NOT recorded in dedupe.
			await assert.rejects(() =>
				feed.committed(
					{
						conversation: ids.conversation("1"),
						entryId: 301,
						kind: "chat",
						authorName: "Jan",
						authorIsPerson: true,
						text: "@Gemini cancelled before dispatch",
						cwd: tmpDir,
					},
					withAbortSignal(AbortSignal.abort(), context),
				),
			);
			assert.equal(acpPrompts().length, 0);
			const recordedPreCancel = await t.host.root(
				async (ctx) => (await ctx.get(EmbassyStore, {})).hasRoutedCommit({ key: `${session}:1:301` }, ctx),
				context,
			);
			assert.equal(recordedPreCancel, false);

			// 2. Post-dispatch cancellation: `session/new` is already in flight (350ms), caller cancels at 120ms.
			//    AGY still accepts the prompt, so coordinator MUST finish route + dedupe persistence and suppress replay.
			process.env.MOCK_ACP_NEW_MS = "350";
			await assert.rejects(() =>
				feed.committed(
					{
						conversation: ids.conversation("1"),
						entryId: 301,
						kind: "chat",
						authorName: "Jan",
						authorIsPerson: true,
						text: "@Gemini cancelled after dispatch",
						cwd: tmpDir,
					},
					withAbortSignal(AbortSignal.timeout(120), context),
				),
			);
			await eventually("post-dispatch prompt accepted and dedupe recorded", async () => {
				const routed = await t.host.root(
					async (ctx) => (await ctx.get(EmbassyStore, {})).hasRoutedCommit({ key: `${session}:1:301` }, ctx),
					context,
				);
				return routed && acpPrompts().some((p) => p.text.includes("@Gemini cancelled after dispatch"));
			});
			const routeAfterPostCancel = await t.host.root(
				async (ctx) => (await ctx.get(EmbassyStore, {})).routeOf({ roamSession: session }, ctx),
				context,
			);
			assert.ok(routeAfterPostCancel?.agyConversationId, "route must be persisted when dispatch was accepted");

			// Replaying entry 301 must return routed: false (no double-dispatch).
			const replay = await feed.committed(
				{
					conversation: ids.conversation("1"),
					entryId: 301,
					kind: "chat",
					authorName: "Jan",
					authorIsPerson: true,
					text: "@Gemini cancelled after dispatch",
					cwd: tmpDir,
				},
				context,
			);
			assert.equal(replay.routed, false);
			assert.equal(acpPrompts().length, 1);

			// 3. Shutdown during queued mention work: Mention A starts a slow spawn on a fresh session, Mention B queues
			//    behind it, and shutting down the server stops Mention B from ever dispatching or recording dedupe.
			const session2 = await makeSession("Shutdown Room");
			const client2 = await t.client({ kind: "worker", session: session2 }, context);
			const feed2 = await client2.get(EmbassyFeed, {}, context);
			process.env.MOCK_ACP_NEW_MS = "600";
			const first = feed2
				.committed(
					{
						conversation: ids.conversation("1"),
						entryId: 401,
						kind: "chat",
						authorName: "Jan",
						authorIsPerson: true,
						text: "@Gemini first before shutdown",
						cwd: tmpDir,
					},
					context,
				)
				.catch(() => ({ routed: false }));
			// Wait until Mention A actually starts spawning before queueing Mention B and shutting down.
			await eventually("first spawn started", () => acpSpawns() >= 2);
			const second = feed2
				.committed(
					{
						conversation: ids.conversation("1"),
						entryId: 402,
						kind: "chat",
						authorName: "Jan",
						authorIsPerson: true,
						text: "@Gemini queued during shutdown",
						cwd: tmpDir,
					},
					context,
				)
				.catch(() => ({ routed: false }));

			await client2.close(context);
			await workerClient.close(context);
			await t.close(context);
			t = undefined as never;
			await Promise.all([first, second]);
			await pause(200);

			assert.ok(
				!acpPrompts().some((p) => p.text.includes("@Gemini queued during shutdown")),
				"queued mention must never dispatch after shutdown",
			);
			const stateAfterShutdown = JSON.parse(readFileSync(join(embassyDir, "state.json"), "utf8")) as {
				routedCommits?: string[];
			};
			assert.ok(!stateAfterShutdown.routedCommits?.includes(`${session2}:1:402`));
			return;
		} finally {
			if (t) await workerClient.close(context);
		}
	});
});
