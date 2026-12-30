// Streamable HTTP MCP server (`/embassy/mcp`) hosted directly on Pi Roam's HTTP server under Bearer Person auth.

import { randomUUID } from "node:crypto";
import {
	type Ctx,
	callerKeyOf,
	checkValue,
	contribute,
	type FacetHost,
	forbidden,
	isChordError,
	type JsonValue,
	Locate,
	NOT_ASKED,
	type PersonId,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type Reference,
	SelectionList,
	type SelectionRow,
	SessionId,
	sessionOf,
	type ThingId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { SessionSearch } from "@earendil-works/pi-roam/v1/search";
import {
	Http,
	type HttpRequest,
	type HttpResponse,
	People,
	ServerRuntime,
	SessionAccess,
	serveSelections,
	WorkerRunners,
} from "@earendil-works/pi-roam/v1/server";
import {
	AgentConversation,
	SessionControl,
	type SessionSummary,
	SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import { hasSessionTick } from "./access.ts";
import { AgyConversationId, EmbassyStore } from "./contract.ts";
import { embassyPlugin } from "./plugin.ts";

/** Every live Pi Roam session, listed server-side without waking any worker. */
const AllSessions = embassyPlugin.selection("all-sessions", {
	kinds: [SessionWorkspace],
	depth: "everything",
	sort: [],
});

/** Bounds concurrent `SessionAccess` / `Locate` checks while filtering `roam_list`. */
const ACCESS_BATCH = 16;

/** Default and maximum session count returned by `roam_list`. */
const LIST_DEFAULT = 50;
const LIST_MAX = 200;

/** Default and maximum message count returned by `roam_read`. */
const READ_DEFAULT = 25;
const READ_MAX = 100;

/** Default and maximum search hit count returned by `roam_search`. */
const SEARCH_DEFAULT = 20;
const SEARCH_MAX = 100;

/** JSON-RPC 2.0 request envelope accepted by `/embassy/mcp`. */
type JsonRpcRequest = {
	jsonrpc?: unknown;
	id?: string | number | null;
	method?: unknown;
	params?: Record<string, unknown>;
};

/** Tool catalog advertised by `tools/list` on `/embassy/mcp`. */
const MCP_TOOLS: JsonValue = [
	{
		name: "roam_list",
		description:
			"List Pi Roam sessions accessible to you with live state (awake/sleeping) and workspace path, without waking sleeping workers.",
		inputSchema: {
			type: "object",
			properties: {
				state: {
					type: "string",
					enum: ["all", "awake", "sleeping"],
					description: "Filter by worker state (default: all).",
				},
				query: {
					type: "string",
					description: "Optional case-insensitive substring filter on session title or workspace path.",
				},
				limit: {
					type: "integer",
					minimum: 1,
					maximum: LIST_MAX,
					description: `Maximum sessions to return (default ${LIST_DEFAULT}).`,
				},
			},
		},
	},
	{
		name: "roam_search",
		description:
			"Full-text search across committed messages in all Pi Roam sessions you can read, without waking sleeping workers.",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "Search terms." },
				limit: {
					type: "integer",
					minimum: 1,
					maximum: SEARCH_MAX,
					description: `Maximum matches to return (default ${SEARCH_DEFAULT}).`,
				},
			},
			required: ["query"],
		},
	},
	{
		name: "roam_read",
		description:
			"Read recent committed messages from a Pi Roam session. Uses the server index (zero worker wakes) by default; set live=true only when you specifically need unindexed in-flight answers from a running session.",
		inputSchema: {
			type: "object",
			properties: {
				session: { type: "string", description: "Target Pi Roam session id." },
				conversation: { type: "string", description: "Optional conversation key within the session." },
				before: { type: "integer", minimum: 1, description: "Exclusive entry id cursor for older pages." },
				limit: {
					type: "integer",
					minimum: 1,
					maximum: READ_MAX,
					description: `Maximum messages to return (default ${READ_DEFAULT}).`,
				},
				live: {
					type: "boolean",
					description: "Read latest final answers directly from the session worker (wakes worker if asleep).",
				},
			},
			required: ["session"],
		},
	},
	{
		name: "roam_send",
		description:
			"Send a message into a Pi Roam session under your signed-in Person identity (wakes only the target session). Records your AGY conversation id automatically from MCP metadata for reply routing.",
		inputSchema: {
			type: "object",
			properties: {
				session: { type: "string", description: "Target Pi Roam session id." },
				text: { type: "string", description: "Message text to send." },
				to: {
					type: "string",
					enum: ["agent", "people"],
					description: "Deliver to the session's agent (default) or to people in chat mode.",
				},
				whenBusy: {
					type: "string",
					enum: ["followUp", "steer"],
					description: "How to queue when the target agent is busy (default: followUp).",
				},
				conversation: { type: "string", description: "Optional conversation key within the session." },
				requestId: { type: "string", description: "Optional idempotency key." },
				agyConversationId: {
					type: "string",
					description: "Optional explicit AGY conversation id override for reply routing.",
				},
			},
			required: ["session", "text"],
		},
	},
	{
		name: "roam_inbox",
		description: "Check (and optionally acknowledge/drain) pending messages queued for your AGY conversation.",
		inputSchema: {
			type: "object",
			properties: {
				agyConversationId: {
					type: "string",
					description: "Optional AGY conversation id (defaults to caller conversation from MCP _meta).",
				},
				ack: {
					type: "boolean",
					description: "If true, atomically claim and clear the returned inbox items (default: false).",
				},
			},
		},
	},
	{
		name: "roam_join",
		description:
			"Redeem a Pi Roam invite link or token under your signed-in Embassy Person identity to join a shared session or workspace.",
		inputSchema: {
			type: "object",
			properties: {
				invite: {
					type: "string",
					description:
						"Pi Roam invite URL (with #token fragment or /_pi-roam/invite/<token> path) or raw invite token.",
				},
			},
			required: ["invite"],
		},
	},
];

/** Registers the `/embassy/mcp` Streamable HTTP routes on Pi Roam's HTTP server. */
export function serveEmbassyMcp(host: FacetHost<PiRoamPrincipal>): void {
	serveSelections(host, [AllSessions]);
	contribute(host, embassyPlugin.id("mcp"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const runners = self.registry(WorkerRunners);
		const store = self.get(EmbassyStore, {});
		/** Returns currently running worker session ids without starting any worker. */
		const runningNow = (): ReadonlySet<string> =>
			new Set(
				Object.entries(runners.value?.state() ?? {})
					.filter(([, worker]) => worker.status === "running")
					.map(([session]) => session),
			);
		self.contribute(Http, {
			routes: {
				"POST /embassy/mcp": {
					handler: (request, ctx) =>
						handleMcpPost(request, ctx as Ctx<PiRoamPrincipal>, runtime.value, runningNow, store),
				},
				// Streamable HTTP 2025-03-26 allows 405 on GET when the server offers no standalone SSE stream.
				"GET /embassy/mcp": {
					handler: async (_request, ctx) => {
						requirePerson(ctx.principal as PiRoamPrincipal | undefined);
						return { kind: "error", status: 405, message: "Method Not Allowed" };
					},
				},
				"DELETE /embassy/mcp": {
					handler: async (_request, ctx) => {
						requirePerson(ctx.principal as PiRoamPrincipal | undefined);
						return { kind: "json", value: null, status: 204 };
					},
				},
			},
		});
	});
}

/** Handles one JSON-RPC 2.0 Streamable HTTP POST request on `/embassy/mcp`. */
async function handleMcpPost(
	request: HttpRequest,
	ctx: Ctx<PiRoamPrincipal>,
	runtime: ServerRuntime,
	runningNow: () => ReadonlySet<string>,
	store: Reference<typeof EmbassyStore>,
): Promise<HttpResponse> {
	const principal = requirePerson(ctx.principal);
	let body: JsonRpcRequest;
	try {
		const parsed = await request.json();
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			return rpcError(null, -32600, "Invalid Request: expected JSON-RPC object");
		}
		body = parsed as JsonRpcRequest;
	} catch {
		return rpcError(null, -32700, "Parse error");
	}

	// JSON-RPC notifications omit `id` and expect 202 Accepted with an empty body under Streamable HTTP.
	if (body.id === undefined) {
		return { kind: "error", status: 202, message: "" };
	}

	const id = body.id;
	const method = typeof body.method === "string" ? body.method : "";
	const params = body.params && typeof body.params === "object" ? body.params : {};

	switch (method) {
		case "initialize": {
			const requestedVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-03-26";
			return rpcOk(id, {
				protocolVersion: requestedVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "pi-roam-embassy", version: "0.1.0" },
			});
		}
		case "ping":
			return rpcOk(id, {});
		case "tools/list":
			return rpcOk(id, { tools: MCP_TOOLS });
		case "tools/call":
			return handleToolCall(id, params, principal, ctx, runtime, runningNow, store);
		default:
			return rpcError(id, -32601, `Method not found: ${method}`);
	}
}

/** Dispatches an MCP `tools/call` invocation and formats errors as MCP `isError` tool results. */
async function handleToolCall(
	id: string | number | null,
	params: Record<string, unknown>,
	principal: Extract<PiRoamPrincipal, { kind: "person" }>,
	ctx: Ctx<PiRoamPrincipal>,
	runtime: ServerRuntime,
	runningNow: () => ReadonlySet<string>,
	store: Reference<typeof EmbassyStore>,
): Promise<HttpResponse> {
	const name = typeof params.name === "string" ? params.name : "";
	const args =
		params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
			? (params.arguments as Record<string, unknown>)
			: {};
	const meta =
		params._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
			? (params._meta as Record<string, unknown>)
			: undefined;
	const metaConversationId = extractMetaConversationId(meta);

	try {
		let result: JsonValue;
		switch (name) {
			case "roam_list":
				result = await toolRoamList(args, principal, ctx, runtime, runningNow);
				break;
			case "roam_search":
				result = await toolRoamSearch(args, ctx);
				break;
			case "roam_read":
				result = await toolRoamRead(args, principal, ctx, runtime);
				break;
			case "roam_send":
				result = await toolRoamSend(args, metaConversationId, principal, ctx, runtime, store);
				break;
			case "roam_inbox":
				result = await toolRoamInbox(args, metaConversationId, principal, ctx, store);
				break;
			case "roam_join":
				result = await toolRoamJoin(args, principal, ctx);
				break;
			default:
				return rpcError(id, -32601, `Unknown tool: ${name}`);
		}
		return rpcOk(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return rpcOk(id, { isError: true, content: [{ type: "text", text: message }] });
	}
}

/** Lists accessible Pi Roam sessions with live worker awake/sleeping state, waking zero workers. */
async function toolRoamList(
	args: Record<string, unknown>,
	principal: Extract<PiRoamPrincipal, { kind: "person" }>,
	ctx: Ctx<PiRoamPrincipal>,
	runtime: ServerRuntime,
	runningNow: () => ReadonlySet<string>,
): Promise<JsonValue> {
	const stateFilter = args.state === "awake" || args.state === "sleeping" ? args.state : "all";
	const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
	const limit = clampInt(args.limit, LIST_DEFAULT, 1, LIST_MAX);

	// Read the list of all sessions as the server, then enforce live per-session read access for `principal`.
	const rows = await loadAllSessionRows(runtime, "list", ctx);

	const running = runningNow();

	const accessible: Array<{
		session: SessionId;
		title: string;
		path: string[];
		workerState: "awake" | "sleeping";
		runState: string;
		lastMessageAt: number;
	}> = [];

	// Check live `SessionAccess` `"read"` in bounded batches so Private/unshared sessions are never disclosed.
	for (let i = 0; i < rows.length; i += ACCESS_BATCH) {
		ctx.abortSignal?.throwIfAborted();
		const batch = rows.slice(i, i + ACCESS_BATCH);
		const checked = await Promise.all(batch.map((row) => resolveVisibleRow(row, principal.person, running, ctx)));
		for (const item of checked) {
			if (item === null) continue;
			if (stateFilter !== "all" && item.workerState !== stateFilter) continue;
			if (query.length > 0) {
				const haystack = `${item.title} ${item.path.join(" / ")} ${item.session}`.toLowerCase();
				if (!haystack.includes(query)) continue;
			}
			accessible.push(item);
		}
	}

	accessible.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
	const items = accessible.slice(0, limit);
	const personName = await lookupPersonName(principal.person, ctx);
	return {
		person: principal.person,
		...(personName === null ? {} : { personName }),
		totalAccessible: accessible.length,
		omitted: accessible.length - items.length,
		sessions: items,
	};
}

/** Verifies live read access and permitted ancestor path for one `SelectionRow` without waking its worker. */
async function resolveVisibleRow(
	row: SelectionRow,
	person: PersonId,
	running: ReadonlySet<string>,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<{
	session: SessionId;
	title: string;
	path: string[];
	workerState: "awake" | "sleeping";
	runState: string;
	lastMessageAt: number;
} | null> {
	const session = sessionOf(row.row as WorkspaceId);
	const access = await ctx.get(SessionAccess, { session, callerKey: callerKeyOf({ kind: "person", person }) });
	try {
		const given = access.state.value.kind === "live" ? access.answer.value : null;
		if (!given?.ticks.includes("read")) return null;
		const path = await locateNames(session, given.agentThing, ctx);
		// Fail closed if Locate denied or read access was revoked concurrently during Locate.
		const stillGiven = access.state.value.kind === "live" ? access.answer.value : null;
		if (path === null || !stillGiven?.ticks.includes("read")) return null;
		const title = path.at(-1);
		if (title === undefined) return null;
		const summary = row.summary as SessionSummary | null;
		return {
			session,
			title,
			path: path.slice(0, -1),
			workerState: running.has(session) ? "awake" : "sleeping",
			runState: summary?.run ?? "idle",
			lastMessageAt: row.touchedAt,
		};
	} finally {
		access.release();
	}
}

/** Searches indexed Pi Roam messages as `ctx`'s signed-in person, waking zero workers. */
async function toolRoamSearch(args: Record<string, unknown>, ctx: Ctx<PiRoamPrincipal>): Promise<JsonValue> {
	const query = typeof args.query === "string" ? args.query.trim() : "";
	if (query.length === 0) throw new Error("roam_search: query must be a non-empty string");
	const limit = clampInt(args.limit, SEARCH_DEFAULT, 1, SEARCH_MAX);
	const search = await ctx.get(SessionSearch, {});
	try {
		const hits = await search.search({ query, limit }, ctx);
		return { hits };
	} finally {
		search.release();
	}
}

/** Reads recent messages from a session using `SessionSearch.window` (zero wakes) or `SessionControl.answer` if `live`. */
async function toolRoamRead(
	args: Record<string, unknown>,
	principal: Extract<PiRoamPrincipal, { kind: "person" }>,
	ctx: Ctx<PiRoamPrincipal>,
	runtime: ServerRuntime,
): Promise<JsonValue> {
	const session = parseSessionId(args.session);
	const conversation = parseOptionalConversationKey(args.conversation);
	const limit = clampInt(args.limit, READ_DEFAULT, 1, READ_MAX);
	const before =
		typeof args.before === "number" && Number.isInteger(args.before) && args.before >= 1
			? (args.before as never)
			: undefined;

	if (args.live === true) {
		// Enforce live `read` tick for `principal` before reaching into the target worker via server root.
		await requireSessionTick(session, principal.person, "read", ctx);
		const live = await runtime.host.root(async (root) => {
			const control = await root.get(SessionControl, { session });
			return control.answer({ ...(conversation === undefined ? {} : { conversation }), entries: limit }, root);
		}, ctx);
		return { source: "live", session, ...live };
	}

	const search = await ctx.get(SessionSearch, {});
	try {
		const page = await search.window(
			{
				session,
				...(conversation === undefined ? {} : { conversation }),
				...(before === undefined ? {} : { before }),
				limit,
			},
			ctx,
		);
		return { source: "index", session, ...page };
	} finally {
		search.release();
	}
}

/** Sends a message into a Pi Roam session under `principal`'s identity and records the AGY reply route. */
async function toolRoamSend(
	args: Record<string, unknown>,
	metaConversationId: string | undefined,
	principal: Extract<PiRoamPrincipal, { kind: "person" }>,
	ctx: Ctx<PiRoamPrincipal>,
	runtime: ServerRuntime,
	store: Reference<typeof EmbassyStore>,
): Promise<JsonValue> {
	const session = parseSessionId(args.session);
	const text = typeof args.text === "string" ? args.text : "";
	if (text.trim().length === 0) throw new Error("roam_send: text must be non-empty");
	const to = args.to === "people" ? "people" : "agent";
	const whenBusy = args.whenBusy === "steer" ? "steer" : "followUp";
	const conversation = parseOptionalConversationKey(args.conversation);
	const requestId =
		typeof args.requestId === "string" && args.requestId.trim().length > 0
			? args.requestId.trim().slice(0, 180)
			: `embassy-${randomUUID()}`;
	const agyConversationId = parseOptionalAgyConversationId(args.agyConversationId) ?? metaConversationId;

	// Verify live `send` tick for `principal` before waking the target session or placing any message.
	await requireSessionTick(session, principal.person, "send", ctx);

	// Record authenticated MCP send provenance before committing so the commit observer never echoes it back to AGY,
	// even if Gemini uses a different display name or hasn't posted a Stop callback yet.
	const echoId = await store.recordMcpSend({ roamSession: session, person: principal.person, text }, ctx);
	try {
		if (to === "people") {
			const targetConversation = conversation ?? (await resolveMainConversation(session, runtime, ctx));
			const conv = await ctx.get(AgentConversation, { session, conversation: targetConversation });
			try {
				if (conv.submit === undefined) throw forbidden(`agy-embassy: missing "send" access to session ${session}`);
				await conv.submit({ parts: [text], whenBusy, to: "people", requestId }, ctx);
			} finally {
				conv.release();
			}
		} else {
			await runtime.host.root(async (root) => {
				const control = await root.get(SessionControl, { session });
				await control.send(
					{
						...(conversation === undefined ? {} : { conversation }),
						text,
						author: { kind: "person", person: principal.person, name: principal.name },
						requestId,
						whenBusy,
					},
					root,
				);
			}, ctx);
		}
	} catch (error) {
		await store.dropMcpSend({ id: echoId }, ctx).catch(() => {});
		throw error;
	}

	if (agyConversationId !== undefined) {
		// Custom one-off agents (e.g. code-reviewer) must not hijack a session's default `@Gemini` mention route.
		const recordedAgent = await store.agentOf({ agyConversationId }, ctx);
		if (recordedAgent === null) {
			await store.recordRoute({ roamSession: session, agyConversationId }, ctx);
		}
	}

	return {
		sent: true,
		session,
		to,
		whenBusy,
		requestId,
		...(agyConversationId === undefined ? {} : { agyConversationId }),
	};
}

/** Reads (and optionally acknowledges) pending inbox messages that `principal` has live read access to. */
async function toolRoamInbox(
	args: Record<string, unknown>,
	metaConversationId: string | undefined,
	principal: Extract<PiRoamPrincipal, { kind: "person" }>,
	ctx: Ctx<PiRoamPrincipal>,
	store: Reference<typeof EmbassyStore>,
): Promise<JsonValue> {
	const agyConversationId = parseOptionalAgyConversationId(args.agyConversationId) ?? metaConversationId;
	if (agyConversationId === undefined) {
		throw new Error("roam_inbox: agyConversationId is required when not provided in MCP _meta");
	}
	const ack = args.ack === true;
	const pending = await store.readInbox({ agyConversationId, ack: false }, ctx);
	// Filter strictly by live `read` access on each message's `fromSession` so Private messages are never exposed or deleted.
	const readable: typeof pending = [];
	const cache = new Map<SessionId, boolean>();
	for (const msg of pending) {
		if (msg.fromSession !== undefined) {
			let allowed = cache.get(msg.fromSession);
			if (allowed === undefined) {
				allowed = await hasSessionTick(msg.fromSession, principal.person, "read", ctx);
				cache.set(msg.fromSession, allowed);
			}
			if (!allowed) continue;
		}
		readable.push(msg);
	}

	if (!ack) return { agyConversationId, ack: false, messages: readable };

	const claimed: typeof pending = [];
	for (const msg of readable) {
		const got = await store.claimInboxItem({ agyConversationId, messageId: msg.id }, ctx);
		if (got !== null) claimed.push(got);
	}
	return { agyConversationId, ack: true, messages: claimed };
}

/** Ensures the caller is a signed-in Pi Roam `Person` (rejecting server, worker, or anonymous callers). */
function requirePerson(principal: PiRoamPrincipal | undefined): Extract<PiRoamPrincipal, { kind: "person" }> {
	if (principal?.kind !== "person") throw forbidden("agy-embassy: a signed-in person is required");
	return principal;
}

/** Verifies that `person` holds `tick` (`"read"` or `"send"`) on `session` right now, throwing `forbidden` otherwise. */
async function requireSessionTick(
	session: SessionId,
	person: PersonId,
	tick: "read" | "send",
	ctx: Ctx<PiRoamPrincipal>,
): Promise<void> {
	if (!(await hasSessionTick(session, person, tick, ctx))) {
		throw forbidden(`agy-embassy: missing "${tick}" access to session ${session}`);
	}
}

/** Resolves the session's permitted ancestor names + title via `Locate`, or `null` if unavailable. */
async function locateNames(session: SessionId, thing: ThingId, ctx: Ctx<PiRoamPrincipal>): Promise<string[] | null> {
	try {
		const locate = await ctx.get(Locate, { ...NOT_ASKED, workspace: session, thing });
		try {
			const located = locate.state.value.kind === "live" ? locate.located.value : null;
			return located?.kind === "ready" ? located.path.map((p) => p.name) : null;
		} finally {
			locate.release();
		}
	} catch (error) {
		if (isChordError(error) && error.code === "forbidden") return null;
		throw error;
	}
}

/** Reads all `AllSessions` selection rows server-side without waking any worker. */
async function loadAllSessionRows(
	runtime: ServerRuntime,
	screen: string,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<SelectionRow[]> {
	return runtime.host.root(async (root) => {
		const list = await root.get(SelectionList, {
			screen: embassyPlugin.id(screen),
			selection: AllSessions.name,
			workspace: PI_WORKSPACE,
		});
		const followed = await list.list.watch(root);
		followed.start(async () => {});
		try {
			while (list.list.value.moreAfter) await list.more(root);
			return [...list.list.value.rows];
		} finally {
			await followed.stop();
			list.release();
		}
	}, ctx);
}

/** Resolves a session's main conversation key from `SelectionList` summary without waking other sessions. */
async function resolveMainConversation(
	session: SessionId,
	runtime: ServerRuntime,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<ConversationKey> {
	const rows = await loadAllSessionRows(runtime, "main-conv", ctx);
	const row = rows.find((r) => sessionOf(r.row as WorkspaceId) === session);
	const summary = row?.summary as SessionSummary | null | undefined;
	// A brand-new session whose worker has never booted yet has `summary === null` and starts on root conversation "1".
	return summary?.main ?? ("1" as ConversationKey);
}

/** Extracts `antigravity.google/conversation_id` from MCP `tools/call` `_meta` when valid. */
function extractMetaConversationId(meta: Record<string, unknown> | undefined): string | undefined {
	if (!meta) return undefined;
	const raw = meta["antigravity.google/conversation_id"];
	return parseOptionalAgyConversationId(raw);
}

/** Redeems a Pi Roam invite URL or bare token under `principal.person` via `People.redeemInvite`. */
async function toolRoamJoin(
	args: Record<string, unknown>,
	principal: Extract<PiRoamPrincipal, { kind: "person" }>,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<JsonValue> {
	const raw = typeof args.invite === "string" ? args.invite.trim() : "";
	const link = extractInviteToken(raw);
	if (link.length === 0 || link.length > 1000) {
		throw new Error("roam_join: invite must be a non-empty Pi Roam invite URL or token");
	}
	const people = await ctx.get(People, {});
	try {
		const redeemed = await people.redeemInvite({ link, person: principal.person }, ctx);
		if (redeemed.kind !== "joined") {
			const reason = redeemed.kind === "refused" ? redeemed.reason : "invalid";
			throw forbidden(`roam_join: invite refused (${reason})`);
		}
		return {
			joined: true,
			person: principal.person,
			workspace: redeemed.workspace,
			thing: redeemed.thing === "" ? null : redeemed.thing,
			path: [...redeemed.path],
		};
	} finally {
		people.release();
	}
}

/** Looks up the current display name of `person` via `People.named`, returning `null` if unavailable. */
async function lookupPersonName(person: PersonId, ctx: Ctx<PiRoamPrincipal>): Promise<string | null> {
	const people = await ctx.get(People, {});
	try {
		const named = await people.named({ person }, ctx);
		return named?.name ?? null;
	} finally {
		people.release();
	}
}

/** Extracts the raw `<invite>.<secret>` token from a full Pi Roam invite URL or bare token string. */
function extractInviteToken(input: string): string {
	if (!input) return "";
	if (input.includes("://")) {
		try {
			const url = new URL(input);
			if (url.hash.length > 1) return decodeURIComponent(url.hash.slice(1));
			const match = url.pathname.match(/\/(?:_pi-roam|_p4)\/invite\/([^/]+)$/);
			if (match?.[1]) return decodeURIComponent(match[1]);
		} catch {
			return "";
		}
	}
	return input;
}

/** Validates a required `SessionId` tool argument. */
function parseSessionId(value: unknown): SessionId {
	if (checkValue(SessionId, value) !== undefined) throw new Error("agy-embassy: invalid session id");
	return value as SessionId;
}

/** Validates an optional `ConversationKey` tool argument. */
function parseOptionalConversationKey(value: unknown): ConversationKey | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	if (checkValue(ConversationKey, value) !== undefined) throw new Error("agy-embassy: invalid conversation key");
	return value as ConversationKey;
}

/** Validates an optional `AgyConversationId` value. */
function parseOptionalAgyConversationId(value: unknown): string | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	if (checkValue(AgyConversationId, value) !== undefined) {
		throw new Error("agy-embassy: invalid agyConversationId");
	}
	return value as string;
}

/** Clamps a numeric tool argument into `[min, max]`, falling back to `fallback`. */
function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, Math.trunc(value)));
}

/** Builds a successful JSON-RPC 2.0 HTTP response. */
function rpcOk(id: string | number | null, result: JsonValue): HttpResponse {
	return { kind: "json", status: 200, value: { jsonrpc: "2.0", id, result } };
}

/** Builds a JSON-RPC 2.0 error HTTP response. */
function rpcError(id: string | number | null, code: number, message: string): HttpResponse {
	return { kind: "json", status: 200, value: { jsonrpc: "2.0", id, error: { code, message } } };
}
