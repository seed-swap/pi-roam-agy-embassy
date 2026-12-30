// Public schemas, server-local contracts, and worker-to-server contracts for the Antigravity Embassy.

import {
	arr,
	bool,
	EpochMs,
	int,
	method,
	nul,
	obj,
	oneOf,
	opt,
	PersonId,
	Server,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { embassyPlugin } from "./plugin.ts";

/** Maximum consecutive automated turn-ended deliveries per watch before requiring human activity or reset. */
export const TURNS_MAX = 8;

/** How every message of the embassy to a watching session starts; such a message is never routed back to Gemini. */
export const WAKE_PREFIX = "[Antigravity / Gemini ";

/** Strict pattern for an AGY conversation identifier (UUID or safe slug); rejects `.`, `..`, and path separators. */
export const AgyConversationId = str({ min: 1, max: 128, pattern: "^[A-Za-z0-9_-][A-Za-z0-9._-]*$" });

/** Strict pattern for an AGY custom agent name; forbids leading dashes so values can never inject CLI flags. */
export const AgyAgentName = str({ min: 1, max: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" });

/** Discovery scope for an Antigravity custom agent definition. */
export const AgyAgentScope = oneOf("workspace", "global", "plugin", "unknown");

/** Discovery scope for an Antigravity custom agent definition (see `AgyAgentScope`). */
export type AgyAgentScope = Static<typeof AgyAgentScope>;

/** One available Antigravity custom agent returned by `EmbassyPeers.agents`. */
export const AgyAgentInfo = obj({
	name: AgyAgentName,
	description: opt(str()),
	scope: AgyAgentScope,
	sourcePath: opt(str()),
});

/** One available Antigravity custom agent (see `AgyAgentInfo`). */
export type AgyAgentInfo = Static<typeof AgyAgentInfo>;

/** How a watch subscription behaves after a turn completes: once and drop, or wake on every turn up to `TURNS_MAX`. */
export const WatchMode = oneOf("once", "every_turn");

/** How a watch subscription behaves after a turn completes (see `WatchMode`). */
export type WatchMode = Static<typeof WatchMode>;

/** Watch mode accepted on `spawn` and `send`, including `"none"` to opt out of wake-ups. */
export const OptionalWatchMode = oneOf("once", "every_turn", "none");

/** Watch mode accepted on `spawn` and `send` (see `OptionalWatchMode`). */
export type OptionalWatchMode = Static<typeof OptionalWatchMode>;

/** How an incoming message queued for an AGY conversation should be delivered: mid-turn steer or next follow-up. */
export const InboxMode = oneOf("steer", "followUp");

/** How an incoming message queued for an AGY conversation should be delivered (see `InboxMode`). */
export type InboxMode = Static<typeof InboxMode>;

/** Transport override preference: `auto` prefers ACP unless tripped; `tmux` forces interactive TUI fallback. */
export const TransportOverrideSchema = oneOf("auto", "acp", "tmux");

/** Persisted one-strike circuit breaker state. */
export const CircuitStateSchema = obj({
	acpDisabled: bool(),
	trippedAt: opt(int({ min: 0 })),
	reason: opt(str({ max: 2_000 })),
	transportOverride: TransportOverrideSchema,
});

/** Persisted one-strike circuit breaker state (see `CircuitStateSchema`). */
export type CircuitStateWire = Static<typeof CircuitStateSchema>;

/** The fields of a `WatchEntry`, which `AgyWatchResult` builds on. */
const WATCH_FIELDS = {
	id: str({ min: 1, max: 128 }),
	agyConversationId: AgyConversationId,
	roamSession: SessionId,
	conversation: opt(ConversationKey),
	mode: WatchMode,
	/** The queued message whose answer this waits for. While it is in the inbox, no turn's outcome is that answer. */
	message: opt(str({ min: 1, max: 128 })),
	turns: int({ min: 0 }),
	/** Whether this `(agyConversationId, roamSession)` watch is currently blocked by the `TURNS_MAX` anti-loop cap. */
	capped: opt(bool()),
	createdAt: EpochMs,
};

/** A registered subscription that wakes a Pi Roam session when an AGY conversation finishes a turn. */
export const WatchEntry = obj(WATCH_FIELDS);

/** A registered watch subscription (see `WatchEntry`). */
export type WatchEntry = Static<typeof WatchEntry>;

/**
 * Work in an AGY conversation whose outcome is still owed to its watches: from a prompt until its final answer, or
 * until the supervisor says why none came. Kept on disk, so a restart of Pi Roam doesn't forget the debt.
 */
export const AgyRun = obj({
	id: str({ min: 1, max: 128 }),
	agyConversationId: AgyConversationId,
	/** `acp`: runs in a worker process of ours and ends with it. `shared`: runs in AGY's own server or a person's agy. */
	host: oneOf("acp", "shared"),
	startedAt: EpochMs,
});

/** Work in an AGY conversation whose outcome is still owed (see `AgyRun`). */
export type AgyRun = Static<typeof AgyRun>;

/** Watch result of `EmbassyPeers.watch`; `warning` says when answers are withheld or blocked by the anti-loop cap. */
export const AgyWatchResult = obj({ ...WATCH_FIELDS, turnsMax: opt(int({ min: 1 })), warning: opt(str()) });

/** What a new run is to wake a session with (see `WatchEntry`). */
export const RunWatch = obj({ roamSession: SessionId, conversation: opt(ConversationKey), mode: WatchMode });

/** What a new run is to wake a session with (see `RunWatch`). */
export type RunWatch = Static<typeof RunWatch>;

/** Records which AGY conversation most recently sent a message into a Pi Roam session. */
export const RouteEntry = obj({
	roamSession: SessionId,
	agyConversationId: AgyConversationId,
	updatedAt: EpochMs,
});

/** A recorded reply route from a Pi Roam session back to an AGY conversation (see `RouteEntry`). */
export type RouteEntry = Static<typeof RouteEntry>;

/** One queued message waiting in an AGY conversation's atomic filesystem inbox. */
export const InboxMessage = obj({
	id: str({ min: 1, max: 128 }),
	agyConversationId: AgyConversationId,
	fromSession: opt(SessionId),
	fromName: str({ min: 1, max: 200 }),
	text: str({ min: 1, max: 200_000 }),
	mode: InboxMode,
	createdAt: EpochMs,
});

/** One queued message waiting in an AGY conversation's inbox (see `InboxMessage`). */
export type InboxMessage = Static<typeof InboxMessage>;

/** Payload posted by AGY's Stop hook to `/embassy/agy/turn-ended`. */
export const TurnEndedPayload = obj({
	conversationId: AgyConversationId,
	stepIndex: int({ min: 0 }),
	terminationReason: str({ min: 1, max: 128 }),
	finalResponse: str({ max: 500_000 }),
	error: opt(str({ max: 10_000 })),
	cwd: opt(str({ max: 2_000 })),
});

/** Payload posted by AGY's Stop hook (see `TurnEndedPayload`). */
export type TurnEndedPayload = Static<typeof TurnEndedPayload>;

/** One AGY conversation summary returned to Pi Roam agents. */
export const AgyConversationRow = obj({
	conversationId: AgyConversationId,
	title: str(),
	preview: str(),
	status: oneOf("active", "idle"),
	workspaces: arr(str()),
	stepCount: int({ min: 0 }),
	lastModified: str(),
});

/** One AGY search hit returned to Pi Roam agents. */
export const AgySearchHitRow = obj({
	conversationId: AgyConversationId,
	title: str(),
	snippet: str(),
	firstStep: int({ min: 0 }),
	lastStep: int({ min: 0 }),
	lastModified: str(),
});

/** One chronological transcript message returned to Pi Roam agents. */
export const AgyTranscriptMessageRow = obj({
	stepIndex: int({ min: 0 }),
	role: oneOf("user", "assistant"),
	content: str(),
	createdAt: str(),
});

/** Result of reading a chronological slice of an AGY conversation's transcript. */
export const AgyTranscriptWindowRow = obj({
	conversationId: AgyConversationId,
	messages: arr(AgyTranscriptMessageRow),
	more: bool(),
	totalMessages: int({ min: 0 }),
});

/** Delivery result of `EmbassyPeers.send`. */
export const AgySendResult = obj({
	conversationId: AgyConversationId,
	delivery: oneOf("queued_mid_turn", "resumed"),
	transport: oneOf("acp", "tmux", "hook_inbox"),
	watched: bool(),
	watchCapped: opt(bool()),
	watchTurns: opt(int({ min: 0 })),
	watchTurnsMax: opt(int({ min: 1 })),
	messageId: opt(str()),
	warning: opt(str()),
});

/** Spawn result of `EmbassyPeers.spawn`. */
export const AgySpawnResult = obj({
	conversationId: AgyConversationId,
	transport: oneOf("acp", "tmux"),
	status: oneOf("started"),
	watched: bool(),
	agent: opt(AgyAgentName),
	warning: opt(str()),
});

/** Close result of `EmbassyPeers.close`. */
export const AgyCloseResult = obj({
	conversationId: AgyConversationId,
	closed: bool(),
	unwatched: int({ min: 0 }),
});

/** Current Embassy operational status including active transport and one-strike circuit breaker state. */
export const EmbassyStatusRow = obj({
	activeTransport: oneOf("acp", "tmux"),
	circuit: CircuitStateSchema,
	busyConversations: arr(AgyConversationId),
	warmConversations: arr(AgyConversationId),
	watches: arr(WatchEntry),
	routeCount: int({ min: 0 }),
});

/** Server-local control object for managing embassy watches, reply routes, circuit breaker, and atomic AGY inbox. */
export const EmbassyStore = embassyPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		/** Records which AGY conversation last wrote to a Pi Roam session. */
		recordRoute: method(obj({ roamSession: SessionId, agyConversationId: AgyConversationId }), RouteEntry),
		/** Clears every mention route currently pointing to `agyConversationId` and returns how many were cleared. */
		clearRoutesForConversation: method(obj({ agyConversationId: AgyConversationId }), int({ min: 0 })),
		/** Reads the recorded AGY conversation for a Pi Roam session, if any. */
		routeOf: method(obj({ roamSession: SessionId }), union([RouteEntry, nul()])),
		/** Counts all recorded reply routes. */
		routeCount: method(obj({}), int({ min: 0 })),
		/** Returns whether a committed Pi Roam entry key has already been routed to AGY. */
		hasRoutedCommit: method(obj({ key: str({ min: 1, max: 300 }) }), bool()),
		/** Records that a committed Pi Roam entry key has been routed so replays never double-route it. */
		recordRoutedCommit: method(obj({ key: str({ min: 1, max: 300 }) })),
		/** Records an authenticated MCP `roam_send` so its committed entry never echoes back into AGY. */
		recordMcpSend: method(obj({ roamSession: SessionId, person: PersonId, text: str({ max: 200_000 }) }), str()),
		/** Removes an unplaced MCP `roam_send` echo marker if delivery failed before commit. */
		dropMcpSend: method(obj({ id: str({ min: 1, max: 128 }) })),
		/** Consumes a matching authenticated MCP `roam_send` echo marker, returning true if the commit originated there. */
		consumeMcpSend: method(obj({ roamSession: SessionId, person: PersonId, text: str({ max: 200_000 }) }), bool()),
		/** Records the custom `--agent` name bound to an AGY conversation so cold-resumes stay on `TmuxTransport`. */
		recordConversationAgent: method(obj({ agyConversationId: AgyConversationId, agent: AgyAgentName }), AgyAgentName),
		/** Reads the custom `--agent` name bound to an AGY conversation, or `null` for default AGY sessions. */
		agentOf: method(obj({ agyConversationId: AgyConversationId }), union([AgyAgentName, nul()])),
		/** Registers or replaces a turn-ended watch subscription for `(agyConversationId, roamSession)`. */
		watch: method(
			obj({
				agyConversationId: AgyConversationId,
				roamSession: SessionId,
				conversation: opt(ConversationKey),
				mode: WatchMode,
			}),
			WatchEntry,
		),
		/** Removes watches for an AGY conversation (for one session or all sessions). Returns removed count. */
		unwatch: method(obj({ agyConversationId: AgyConversationId, roamSession: opt(SessionId) }), int({ min: 0 })),
		/** Lists watches, optionally filtered to one AGY conversation. */
		listWatches: method(obj({ agyConversationId: opt(AgyConversationId) }), arr(WatchEntry)),
		/** Drops a watch whose session could not be reached, so it doesn't answer for some later turn. */
		dropWatch: method(obj({ watchId: str({ min: 1, max: 128 }) })),
		/** Opens a run, replacing the conversation's previous one, and registers the watches of its prompt with it. */
		openRun: method(
			obj({
				agyConversationId: AgyConversationId,
				host: oneOf("acp", "shared"),
				startedAt: opt(EpochMs),
				watches: opt(arr(RunWatch)),
			}),
			AgyRun,
		),
		/** Opens a run for work found under way, unless the conversation has one, even one being settled. */
		adoptRun: method(obj({ agyConversationId: AgyConversationId, host: oneOf("acp", "shared") })),
		/** Lists the runs nobody is settling yet. */
		openRuns: method(obj({}), arr(AgyRun)),
		/**
		 * Takes a conversation's open run and the watches its outcome goes to, in one step: whatever is registered later
		 * belongs to the next prompt, and so does the watch of a message that still waits in the inbox. A `once` watch is
		 * given out a single time. With `runId`, takes nothing unless that run is still open; then the hook's record is
		 * corrected with it, because that work is over. Leaves the watches of session `except` for the next outcome.
		 * `capped` counts the watches the anti-loop cap keeps silent; with `evenCapped` it keeps none.
		 */
		takeOutcome: method(
			obj({
				agyConversationId: AgyConversationId,
				runId: opt(str({ min: 1, max: 128 })),
				except: opt(SessionId),
				evenCapped: opt(bool()),
			}),
			obj({ run: union([AgyRun, nul()]), watches: arr(WatchEntry), capped: int({ min: 0 }) }),
		),
		/** Remembers the person Gemini is signed in as. */
		recordGemini: method(obj({ person: PersonId })),
		/** The person Gemini is signed in as, or `null` until its first callback. */
		geminiPerson: method(obj({}), union([PersonId, nul()])),
		/** Forgets a settled run; a newer run of the same conversation stays. */
		closeRun: method(obj({ runId: str({ min: 1, max: 128 }) })),
		/** Advances consecutive automated turn count for `(agyConversationId, roamSession)` (dropping `once` watches). */
		markDelivered: method(
			obj({
				watchId: str({ min: 1, max: 128 }),
				agyConversationId: opt(AgyConversationId),
				roamSession: opt(SessionId),
			}),
			obj({ kept: bool(), capped: bool() }),
		),
		/** Reads the current consecutive automated delivery count for `(agyConversationId, roamSession)`. */
		pairTurnsOf: method(obj({ agyConversationId: AgyConversationId, roamSession: SessionId }), int({ min: 0 })),
		/** Resets consecutive automated turn counters for a session (called on human input or owner reset). */
		resetPairTurns: method(obj({ roamSession: SessionId, agyConversationId: opt(AgyConversationId) })),
		/** Purges all routes and watches referencing a permanently removed Pi Roam session. */
		forgetSession: method(obj({ session: SessionId })),
		/** Enqueues a message atomically into an AGY conversation's hook inbox; `watch` waits there with it. */
		enqueueInbox: method(
			obj({
				agyConversationId: AgyConversationId,
				fromSession: opt(SessionId),
				fromName: str({ min: 1, max: 200 }),
				text: str({ min: 1, max: 200_000 }),
				mode: InboxMode,
				watch: opt(RunWatch),
			}),
			InboxMessage,
		),
		/** Lists (and optionally atomically claims/acknowledges) pending messages in an AGY conversation's inbox. */
		readInbox: method(obj({ agyConversationId: AgyConversationId, ack: opt(bool()) }), arr(InboxMessage)),
		/**
		 * Atomically claims one specific queued inbox item by id. With `promote` it becomes a prompt of its own, whose run
		 * brings the watch, so the waiting one goes; otherwise the turn under way has taken it.
		 */
		claimInboxItem: method(
			obj({
				agyConversationId: AgyConversationId,
				messageId: str({ min: 1, max: 128 }),
				promote: opt(bool()),
			}),
			union([InboxMessage, nul()]),
		),
		/** Reads the persistent one-strike circuit breaker state. */
		getCircuit: method(obj({}), CircuitStateSchema),
		/** Latches ACP permanently disabled on first refusal and records the exact reason. */
		tripCircuit: method(obj({ reason: str({ min: 1, max: 2_000 }) }), CircuitStateSchema),
		/** Manually clears the one-strike latch (owner action only). */
		resetCircuit: method(obj({}), CircuitStateSchema),
		/** Sets transport preference (`auto`, `acp`, or `tmux`); ignored while `acpDisabled` is latched true. */
		setTransportOverride: method(obj({ override: TransportOverrideSchema }), CircuitStateSchema),
	},
});

/** Worker- and owner-facing remote contract powering `janbam__agyembassy__*` tools. */
export const EmbassyPeers = embassyPlugin.remote("peers", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: opt(SessionId), isOwner: bool() }),
	methods: {
		list: method(
			obj({
				state: opt(oneOf("all", "active", "idle")),
				query: opt(str({ max: 500 })),
				limit: opt(int({ min: 1, max: 200 })),
			}),
			arr(AgyConversationRow),
		),
		agents: method(
			obj({
				cwd: opt(str({ min: 1, max: 2_000 })),
			}),
			arr(AgyAgentInfo),
		),
		search: method(
			obj({ query: str({ min: 1, max: 500 }), limit: opt(int({ min: 1, max: 50 })) }),
			arr(AgySearchHitRow),
		),
		read: method(
			obj({
				conversationId: AgyConversationId,
				before: opt(int({ min: 1 })),
				limit: opt(int({ min: 1, max: 100 })),
			}),
			AgyTranscriptWindowRow,
		),
		spawn: method(
			obj({
				prompt: str({ min: 1, max: 200_000 }),
				cwd: opt(str({ min: 1, max: 2_000 })),
				agent: opt(AgyAgentName),
				conversation: opt(ConversationKey),
				watch: opt(OptionalWatchMode),
			}),
			AgySpawnResult,
		),
		send: method(
			obj({
				conversationId: AgyConversationId,
				text: str({ min: 1, max: 200_000 }),
				mode: opt(InboxMode),
				cwd: opt(str({ min: 1, max: 2_000 })),
				conversation: opt(ConversationKey),
				watch: opt(OptionalWatchMode),
			}),
			AgySendResult,
		),
		watch: method(
			obj({
				conversationId: AgyConversationId,
				mode: opt(WatchMode),
				conversation: opt(ConversationKey),
			}),
			AgyWatchResult,
		),
		unwatch: method(obj({ conversationId: AgyConversationId }), int({ min: 0 })),
		close: method(obj({ conversationId: AgyConversationId, unwatch: opt(bool()) }), AgyCloseResult),
		status: method(obj({}), EmbassyStatusRow),
		setTransport: method(obj({ override: TransportOverrideSchema }), CircuitStateSchema),
		resetCircuit: method(obj({}), CircuitStateSchema),
	},
});

/** Lightweight worker-to-server feed notifying the Embassy when an already-awake session commits an `@Gemini` message. */
export const EmbassyFeed = embassyPlugin.remote("feed", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: SessionId }),
	methods: {
		committed: method(
			obj({
				conversation: ConversationKey,
				entryId: int({ min: 1 }),
				kind: oneOf("chat", "input", "assistant"),
				authorName: str({ min: 1, max: 200 }),
				authorPerson: opt(PersonId),
				authorIsPerson: bool(),
				text: str({ min: 1, max: 200_000 }),
				cwd: opt(str({ min: 1, max: 2_000 })),
			}),
			obj({ routed: bool(), conversationId: opt(AgyConversationId) }),
		),
	},
});
