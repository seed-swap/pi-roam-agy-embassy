// The Antigravity Embassy on a session's worker:
// 1. Exposes `janbam__agyembassy__*` tools for listing, searching, reading, spawning, messaging, and watching AGY.
// 2. Runs a zero-pin commit observer on already-awake workers to route `@Gemini` mentions without keeping idle workers open.

import {
	AssistantEntry,
	arr,
	bool,
	type Context,
	contribute,
	defineFacet,
	described,
	int,
	obj,
	oneOf,
	opt,
	type PersonId,
	type Reference,
	type RegistryValue,
	reportError,
	str,
	until,
	untilAborted,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { conversationKey, INPUT_ENTRY, inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";
import { type ChatData, ChatEntry } from "@earendil-works/pi-roam/v1/sessions";
import { chord, defineExtension, type EntryRecord, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	HarnessPlugins,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
	type SessionSettings as Settings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	AgyAgentInfo,
	AgyAgentName,
	AgyCloseResult,
	AgyConversationId,
	AgyConversationRow,
	AgySearchHitRow,
	AgySendResult,
	AgySpawnResult,
	AgyTranscriptWindowRow,
	AgyWatchResult,
	EmbassyFeed,
	EmbassyPeers,
	EmbassyStatusRow,
	InboxMode,
	OptionalWatchMode,
	WAKE_PREFIX,
	WatchMode,
} from "./contract.ts";
import { hasGeminiMention } from "./mentions.ts";
import { embassyPlugin } from "./plugin.ts";

/** Code-mode namespace registered in every session's prompt for talking to Gemini in Antigravity (`agy`). */
const NAMESPACE = {
	name: "janbam__agyembassy",
	aliases: ["agy", "gemini", "antigravity", "embassy"],
	description:
		"Talk to Gemini in Google Antigravity (`agy`): list, search, read, spawn, steer mid-turn, resume idle sessions, and wake up on Gemini's reply.",
	instructions:
		"Use `janbam__agyembassy__list`, `agents`, `search`, and `read` to inspect AGY sessions and available custom " +
		"agents. Use `spawn` to start a new AGY session (optionally with `agent` from `agents`, routed via interactive " +
		"tmux `agy --agent`) or `send` to steer a busy one / resume an idle one (auto-watches once by default so you wake " +
		"up with Gemini's final response, or with a notice if it stopped without one). Each warm AGY process holds ~500 MiB RSS (auto-reaped after 10 min idle, " +
		"capped at 2 idle warm processes): call `janbam__agyembassy__close` when finished to free RAM immediately " +
		"(history stays on disk and resumes cleanly later).",
} as const;

const listTool = defineTool({
	name: "janbam__agyembassy__list",
	description: "Lists Google Antigravity (`agy`) conversations with live active/idle status and workspaces.",
	parameters: obj({
		state: opt(described(oneOf("all", "active", "idle"), "Filter by status (default: all).")),
		query: opt(described(str({ max: 500 }), "Case-insensitive substring filter on title, preview, or workspace.")),
		limit: opt(described(int({ min: 1, max: 200 }), "Maximum conversations to return (default 30).")),
	}),
	structuredOutputSchema: obj({ conversations: arr(AgyConversationRow) }),
	replay: "safe",
	execute: async (args, _api, context) => {
		const conversations = await chord(async (ctx) => (await ctx.get(EmbassyPeers, {})).list(args, ctx), context);
		return answered({ conversations });
	},
});

const agentsTool = defineTool({
	name: "janbam__agyembassy__agents",
	description:
		"Lists all available Google Antigravity (`agy`) custom agents discoverable via `agy agents` (with scope and frontmatter description when readable).",
	parameters: obj({
		cwd: opt(
			described(
				str({ min: 1, max: 2_000 }),
				"Optional workspace folder path on Pi's machine to include workspace-scoped custom agents.",
			),
		),
	}),
	structuredOutputSchema: obj({ agents: arr(AgyAgentInfo) }),
	replay: "safe",
	execute: async (args, _api, context) => {
		const agents = await chord(async (ctx) => (await ctx.get(EmbassyPeers, {})).agents(args, ctx), context);
		return answered({ agents });
	},
});

const searchTool = defineTool({
	name: "janbam__agyembassy__search",
	description: "Full-text search across Google Antigravity (`agy`) conversations.",
	parameters: obj({
		query: described(str({ min: 1, max: 500 }), "Search terms."),
		limit: opt(described(int({ min: 1, max: 50 }), "Maximum hits to return (default 15).")),
	}),
	structuredOutputSchema: obj({ hits: arr(AgySearchHitRow) }),
	replay: "safe",
	execute: async (args, _api, context) => {
		const hits = await chord(async (ctx) => (await ctx.get(EmbassyPeers, {})).search(args, ctx), context);
		return answered({ hits });
	},
});

const readTool = defineTool({
	name: "janbam__agyembassy__read",
	description: "Reads chronological user and assistant messages from an Antigravity (`agy`) conversation transcript.",
	parameters: obj({
		conversationId: described(AgyConversationId, "AGY conversation id from list/search/spawn."),
		before: opt(described(int({ min: 1 }), "Exclusive stepIndex cursor for reading older turns.")),
		limit: opt(described(int({ min: 1, max: 100 }), "Maximum messages to return (default 20).")),
	}),
	structuredOutputSchema: AgyTranscriptWindowRow,
	replay: "safe",
	execute: async (args, _api, context) => {
		const result = await chord(async (ctx) => (await ctx.get(EmbassyPeers, {})).read(args, ctx), context);
		return answered(result);
	},
});

const spawnTool = defineTool({
	name: "janbam__agyembassy__spawn",
	description:
		"Spawns a new persistent Google Antigravity (`agy`) session with an initial prompt. Pass `agent` (from `janbam__agyembassy__agents`) to launch a custom agent via interactive `agy --agent` in tmux while keeping `agy acp` untouched. By default registers a `once` watch so your Pi Roam session wakes automatically when Gemini finishes, or with a notice of the reason when it stops without a final report. A `warning` in the result means this session can't be shown Gemini's text.",
	parameters: obj({
		prompt: described(str({ min: 1, max: 200_000 }), "Initial prompt for Gemini."),
		cwd: opt(described(str({ min: 1, max: 2_000 }), "Workspace folder path on Pi's machine.")),
		agent: opt(
			described(
				AgyAgentName,
				"Optional custom AGY agent name from `janbam__agyembassy__agents` (spawns via interactive tmux `agy --agent`).",
			),
		),
		watch: opt(described(OptionalWatchMode, "Wake-up subscription mode: once (default), every_turn, or none.")),
	}),
	structuredOutputSchema: AgySpawnResult,
	execute: async (args, _api, context) => {
		const result = await chord(async (ctx) => (await ctx.get(EmbassyPeers, {})).spawn(args, ctx), context);
		return answered(result);
	},
});

const sendTool = defineTool({
	name: "janbam__agyembassy__send",
	description:
		"Sends a message to an existing Antigravity (`agy`) conversation: steers mid-turn via hooks if Gemini is busy, or starts a turn if it is idle or only waits for a background task. Auto-watches `once` by default; `watchCapped` and `warning` report if the anti-loop cap blocks ordinary answer wake-ups or if Gemini lacks send access.",
	parameters: obj({
		conversationId: described(AgyConversationId, "Target AGY conversation id."),
		text: described(str({ min: 1, max: 200_000 }), "Message text to deliver to Gemini."),
		mode: opt(described(InboxMode, "When Gemini is mid-turn: steer (default) or followUp.")),
		cwd: opt(described(str({ min: 1, max: 2_000 }), "Optional workspace folder path for cold resume.")),
		watch: opt(described(OptionalWatchMode, "Wake-up subscription mode: once (default), every_turn, or none.")),
	}),
	structuredOutputSchema: AgySendResult,
	execute: async (args, _api, context) => {
		const result = await chord(async (ctx) => (await ctx.get(EmbassyPeers, {})).send(args, ctx), context);
		return answered(result);
	},
});

const watchTool = defineTool({
	name: "janbam__agyembassy__watch",
	description:
		"Subscribes your Pi Roam session to wake up with Gemini's final response when an AGY conversation finishes a turn, or with a notice when it stops without one. `capped` and `warning` report if the anti-loop cap blocks ordinary answer wake-ups or if Gemini lacks send access.",
	parameters: obj({
		conversationId: described(AgyConversationId, "AGY conversation id to watch."),
		mode: opt(described(WatchMode, "once (default) or every_turn (capped at TURNS_MAX).")),
	}),
	structuredOutputSchema: AgyWatchResult,
	execute: async (args, _api, context) => {
		const entry = await chord(async (ctx) => (await ctx.get(EmbassyPeers, {})).watch(args, ctx), context);
		return answered(entry);
	},
});

const unwatchTool = defineTool({
	name: "janbam__agyembassy__unwatch",
	description: "Unsubscribes your Pi Roam session from turn-ended wake-ups for an AGY conversation.",
	parameters: obj({
		conversationId: described(AgyConversationId, "AGY conversation id to stop watching."),
	}),
	structuredOutputSchema: obj({ removed: int({ min: 0 }) }),
	execute: async (args, _api, context) => {
		const removed = await chord(async (ctx) => (await ctx.get(EmbassyPeers, {})).unwatch(args, ctx), context);
		return answered({ removed });
	},
});

const closeTool = defineTool({
	name: "janbam__agyembassy__close",
	description:
		"Immediately closes the warm AGY subprocess/window for a conversation to free ~500 MiB RSS RAM. Conversation history remains persisted on disk and cold-resumes transparently on future `send` calls.",
	parameters: obj({
		conversationId: described(AgyConversationId, "AGY conversation id whose warm process should be closed."),
		unwatch: opt(
			described(bool(), "Also remove this session's wake-up watches for the conversation (default: true)."),
		),
	}),
	structuredOutputSchema: AgyCloseResult,
	execute: async (args, _api, context) => {
		const result = await chord(async (ctx) => (await ctx.get(EmbassyPeers, {})).close(args, ctx), context);
		return answered(result);
	},
});

const statusTool = defineTool({
	name: "janbam__agyembassy__status",
	description:
		"Shows the Embassy's active transport (`acp` vs `tmux`), one-strike circuit breaker state, busy and warm AGY processes, and active watches.",
	parameters: obj({}),
	structuredOutputSchema: EmbassyStatusRow,
	replay: "safe",
	execute: async (_args, _api, context) => {
		const result = await chord(async (ctx) => (await ctx.get(EmbassyPeers, {})).status({}, ctx), context);
		return answered(result);
	},
});

export default defineFacet((host) => {
	// Register `janbam__agyembassy__*` tools on every session worker.
	contribute(host, embassyPlugin.id("agent"), (self) => {
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: embassyPlugin.id("agent"),
				namespace: NAMESPACE,
				tools: [
					listTool,
					agentsTool,
					searchTool,
					readTool,
					spawnTool,
					sendTool,
					watchTool,
					unwatchTool,
					closeTool,
					statusTool,
				],
			}),
		]);
	});

	// Zero-pin commit observer: watches ONLY already-awake workers for `@Gemini` mentions without contributing WorkerBusy.
	contribute(host, embassyPlugin.id("mention-observer"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harnesses = self.registry(SessionHarness);
		const settings = self.registry(SessionSettings);
		self.onLive(async (ctx) => {
			const feed = runtime.value.host.hold(EmbassyFeed, {}, ctx);
			let detach: (() => void) | undefined;
			const attach = (open: OpenHarness | undefined) => {
				detach?.();
				detach = undefined;
				if (!open || open.closing) return;
				const obs = open.durable.observeCommits({
					advance: ({ changes }) => {
						for (const change of changes) {
							if (change.type !== "entry") continue;
							void notifyMentionIfMatched(change.value, settings, feed, ctx);
						}
					},
					end: () => {
						detach = undefined;
					},
				});
				detach = () => obs.detach();
			};
			const watched = await harnesses.watch(ctx);
			try {
				watched.start(async () => attach(harnesses.value));
				attach(harnesses.value);
				await untilAborted(ctx);
			} finally {
				detach?.();
				await watched.stop();
				feed.release();
			}
		});
	});
});

/** Notifies `EmbassyFeed` when a newly committed main-conversation entry deliberately mentions `@Gemini`. */
async function notifyMentionIfMatched(
	entry: EntryRecord,
	settings: RegistryValue<Settings | undefined | null>,
	feed: Reference<typeof EmbassyFeed>,
	ctx: Context,
): Promise<void> {
	const extracted = extractMentionCandidate(entry);
	if (!extracted) return;
	// Never route Gemini's own messages or Embassy notices back into AGY.
	if (extracted.authorName.trim().toLowerCase() === "gemini" || extracted.text.startsWith(WAKE_PREFIX)) return;
	if (!hasGeminiMention(extracted.text, extracted.authorIsPerson ? "human" : "agent")) return;
	try {
		// Wait briefly if session settings are still arriving so we can verify the entry is on the main conversation.
		if (settings.value === undefined) {
			await until(settings, (s) => s !== undefined, withAbortSignal(AbortSignal.timeout(5_000), ctx));
		}
		const current = settings.value;
		if (!current || !current.known || current.ended) return;
		const convKey = conversationKey(entry.conversationId);
		// Only the session's main conversation participates in `@Gemini` routing; subagent conversations never trigger.
		if (convKey !== current.main) return;

		// Wait briefly if a newly booted worker's EmbassyFeed hold is still binding so early mentions are never dropped.
		if (feed.state.value.kind === "loading") {
			await until(feed.state, (s) => s.kind !== "loading", withAbortSignal(AbortSignal.timeout(5_000), ctx));
		}
		if (feed.state.value.kind !== "live") return;
		await feed.committed(
			{
				conversation: convKey,
				entryId: Number(entry.id),
				kind: extracted.kind,
				authorName: extracted.authorName,
				...(extracted.authorPerson === undefined ? {} : { authorPerson: extracted.authorPerson }),
				authorIsPerson: extracted.authorIsPerson,
				text: extracted.text,
			},
			ctx,
		);
	} catch (error) {
		if (!ctx.abortSignal?.aborted) {
			reportError("agy-embassy: commit observer failed", error, ctx);
		}
	}
}

/**
 * Extracts text and provenance from committed `ChatEntry`, `INPUT_ENTRY` (person or cross-session agent only), or
 * final `AssistantEntry` messages. Rejects internal `subagent` report carriers, `conversation` delegations, and
 * `plugin` notices, and concatenates text parts verbatim (matching Roam's `finalAnswer`) without inventing newlines.
 */
export function extractMentionCandidate(entry: EntryRecord): {
	readonly kind: "chat" | "input" | "assistant";
	readonly authorName: string;
	readonly authorPerson?: PersonId;
	readonly authorIsPerson: boolean;
	readonly text: string;
} | null {
	if (entry.kind === ChatEntry.kind) {
		const data = entry.data as unknown as ChatData | undefined;
		if (!data?.said || !data.author?.name) return null;
		return {
			kind: "chat",
			authorName: data.author.name,
			authorPerson: data.author.person,
			authorIsPerson: true,
			text: data.said,
		};
	}
	const message = entry.model?.[0];
	if (entry.kind === INPUT_ENTRY && message?.role === "user") {
		const author = inputAuthor(entry);
		// Only real people and cross-session agents may route mentions via inputs; reject subagent carriers, internal
		// conversation delegations/assignments, and plugin/Embassy notices.
		if (!author || (author.kind !== "person" && author.kind !== "agent")) return null;
		const content = typeof message.content === "string" ? message.content : saidParts(message.content, entry);
		const text =
			typeof content === "string"
				? content
				: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		if (text.trim() === "") return null;
		return {
			kind: "input",
			authorName: author.name,
			...(author.kind === "person" ? { authorPerson: author.person } : {}),
			authorIsPerson: author.kind === "person",
			text,
		};
	}
	// Session agent's own committed reply: concatenate visible text blocks verbatim as Roam's `finalAnswer` does so
	// split text chunks never invent a line break or quotation boundary.
	if (AssistantEntry.is(entry) && message?.role === "assistant" && message.stopReason === "stop") {
		const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		if (text.trim() === "") return null;
		return { kind: "assistant", authorName: "Session agent", authorIsPerson: false, text };
	}
	return null;
}
