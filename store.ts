// Persistent embassy state (routes, watch subscriptions, one-strike circuit breaker) and atomic AGY hook inbox.

import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	checkValue,
	epochNow,
	type FacetHost,
	invalid,
	type PersonId,
	type PiRoamPrincipal,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { type HookSessionState, readHookSession } from "./agy-discovery.ts";
import { type CircuitState, DEFAULT_CIRCUIT, type TransportOverride } from "./circuit.ts";
import {
	AgyAgentName,
	AgyConversationId,
	type AgyRun,
	EmbassyStore,
	type InboxMessage,
	type InboxMode,
	type RouteEntry,
	type RunWatch,
	TURNS_MAX,
	type WatchEntry,
	type WatchMode,
} from "./contract.ts";

/** Maximum persisted routed-commit dedupe keys kept in `state.json`. */
const ROUTED_COMMITS_MAX = 1_000;

/** Maximum age (5 min) for an in-memory MCP `roam_send` echo-suppression record before expiry. */
const MCP_SEND_TTL_MS = 5 * 60 * 1_000;

/** Maximum in-memory MCP `roam_send` echo markers retained simultaneously. */
const MCP_SEND_MAX = 200;

/** One authenticated MCP `roam_send` recorded to suppress self-echo even before `geminiPerson` is learned. */
type McpSendRecord = {
	readonly id: string;
	readonly roamSession: SessionId;
	readonly person: PersonId;
	readonly text: string;
	readonly createdAt: number;
};

/** Serialized shape of `state.json` on disk. */
type PersistedState = {
	routes: Record<string, RouteEntry>;
	/** Custom `--agent` names bound to AGY conversations so cold-resumes stay on `TmuxTransport`. */
	conversationAgents: Record<string, string>;
	/** Recently routed `${session}:${conversation}:${entryId}` keys so replays/restarts never double-route a commit. */
	routedCommits: string[];
	watches: WatchEntry[];
	/** Consecutive automated turn-ended deliveries per `${agyConversationId}::${roamSession}` pair (survives `once` drops). */
	pairTurns: Record<string, number>;
	/** Work whose outcome is still owed, one per AGY conversation (see `AgyRun`). */
	runs: Record<string, AgyRun>;
	/** The person Gemini is signed in as, learned from its callbacks. */
	geminiPerson?: PersonId;
	circuit: CircuitState;
};

/** Composite key for per-pair anti-loop turn accounting. */
function pairKey(agyConversationId: string, roamSession: SessionId): string {
	return `${agyConversationId}::${roamSession}`;
}

/** Resolves the private embassy state directory, honoring `PI_ROAM_EMBASSY_DIR` for isolated test runs. */
export function resolveEmbassyDir(dataDir: string): string {
	const override = process.env.PI_ROAM_EMBASSY_DIR?.trim();
	return override && override.length > 0 ? override : join(dataDir, "server", "agy-embassy");
}

/** Validates an AGY conversation id against the path-safe schema before touching the filesystem. */
function assertSafeConversationId(conversationId: string): void {
	if (checkValue(AgyConversationId, conversationId) !== undefined) {
		throw invalid("args", `agy-embassy: invalid conversation id "${conversationId}"`);
	}
}

/** Validates an AGY custom agent name against the flag-safe schema before persisting it. */
function assertSafeAgentName(agent: string): void {
	if (checkValue(AgyAgentName, agent) !== undefined) {
		throw invalid("args", `agy-embassy: invalid custom agent name "${agent}"`);
	}
}

/** Ensures `dir` exists with owner-only permissions (`0700`) so tokens and private inbox items stay private. */
function ensurePrivateDir(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
}

/** Atomically writes UTF-8 text to `filePath` (`0600`) via temp file + rename so hooks never read half-written JSON. */
function writeAtomic(filePath: string, content: string): void {
	const temp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
	writeFileSync(temp, content, { mode: 0o600 });
	renameSync(temp, filePath);
}

/**
 * Records that nothing of `conversationId` runs any more, in the hook's own session file: a worker that died could not
 * fire the hook. Without a record there is nothing to correct.
 */
export function recordRest(embassyDir: string, conversationId: string): void {
	const hook = readHookSession(embassyDir, conversationId);
	if (hook === null || hook.status === "idle") return;
	const next: HookSessionState = { ...hook, status: "idle", updatedAt: Date.now(), corrected: true };
	writeAtomic(join(embassyDir, "sessions", `${conversationId}.json`), `${JSON.stringify(next, null, 2)}\n`);
}

/** Disk-backed store for reply routes, watch subscriptions, circuit breaker, and per-conversation atomic hook inboxes. */
class EmbassyFileStore {
	readonly #dir: string;
	readonly #statePath: string;
	readonly #inboxRoot: string;
	#state: PersistedState;
	/** `once` watches a delivery is under way for. In memory: after a crash the outcome is owed again. */
	readonly #claimedWatches = new Set<string>();
	/** Runs being settled, in memory for the same reason. */
	readonly #takenRuns = new Set<string>();
	/** Recent authenticated MCP `roam_send` posts so their commits never bounce back into AGY. */
	readonly #mcpSends: McpSendRecord[] = [];

	constructor(dir: string) {
		this.#dir = dir;
		this.#statePath = join(dir, "state.json");
		this.#inboxRoot = join(dir, "inbox");
		ensurePrivateDir(this.#dir);
		ensurePrivateDir(this.#inboxRoot);
		ensurePrivateDir(join(this.#dir, "sessions"));
		this.#state = this.#load();
	}

	/** Loads persisted routes, custom agent bindings, watches, pair turn counts, and circuit breaker state from disk. */
	#load(): PersistedState {
		if (!existsSync(this.#statePath)) {
			return {
				routes: {},
				conversationAgents: {},
				routedCommits: [],
				watches: [],
				pairTurns: {},
				runs: {},
				circuit: { ...DEFAULT_CIRCUIT },
			};
		}
		const parsed = JSON.parse(readFileSync(this.#statePath, "utf8")) as Partial<PersistedState>;
		const circuit: CircuitState = {
			acpDisabled: parsed.circuit?.acpDisabled === true,
			...(typeof parsed.circuit?.trippedAt === "number" ? { trippedAt: parsed.circuit.trippedAt } : {}),
			...(typeof parsed.circuit?.reason === "string" ? { reason: parsed.circuit.reason } : {}),
			transportOverride:
				parsed.circuit?.transportOverride === "acp" || parsed.circuit?.transportOverride === "tmux"
					? parsed.circuit.transportOverride
					: "auto",
		};
		return {
			routes: parsed.routes ?? {},
			conversationAgents:
				parsed.conversationAgents && typeof parsed.conversationAgents === "object" ? parsed.conversationAgents : {},
			routedCommits: Array.isArray(parsed.routedCommits)
				? parsed.routedCommits.filter((k): k is string => typeof k === "string").slice(-ROUTED_COMMITS_MAX)
				: [],
			watches: Array.isArray(parsed.watches) ? parsed.watches : [],
			pairTurns: parsed.pairTurns && typeof parsed.pairTurns === "object" ? parsed.pairTurns : {},
			runs: parsed.runs && typeof parsed.runs === "object" ? parsed.runs : {},
			...(typeof parsed.geminiPerson === "string" ? { geminiPerson: parsed.geminiPerson } : {}),
			circuit,
		};
	}

	/** Flushes in-memory state atomically to disk. */
	#save(): void {
		writeAtomic(this.#statePath, `${JSON.stringify(this.#state, null, 2)}\n`);
	}

	/** Records which AGY conversation most recently sent a message into `roamSession`. */
	recordRoute(roamSession: SessionId, agyConversationId: string): RouteEntry {
		assertSafeConversationId(agyConversationId);
		const entry: RouteEntry = { roamSession, agyConversationId, updatedAt: epochNow() };
		this.#state.routes[roamSession] = entry;
		this.#save();
		return entry;
	}

	/** Clears every mention route pointing to `agyConversationId` without touching history or custom-agent bindings. */
	clearRoutesForConversation(agyConversationId: string): number {
		assertSafeConversationId(agyConversationId);
		let cleared = 0;
		for (const [session, route] of Object.entries(this.#state.routes)) {
			if (route.agyConversationId !== agyConversationId) continue;
			delete this.#state.routes[session];
			cleared++;
		}
		if (cleared > 0) this.#save();
		return cleared;
	}

	/** Returns the recorded reply route for `roamSession`, or `null` if none exists. */
	routeOf(roamSession: SessionId): RouteEntry | null {
		return this.#state.routes[roamSession] ?? null;
	}

	/** Returns the number of recorded reply routes. */
	routeCount(): number {
		return Object.keys(this.#state.routes).length;
	}

	/** Returns whether a committed Pi Roam entry key was already routed to AGY. */
	hasRoutedCommit(key: string): boolean {
		return this.#state.routedCommits.includes(key);
	}

	/** Persists a routed commit key (bounded FIFO) so replays and restarts never double-route the same entry. */
	recordRoutedCommit(key: string): void {
		if (this.#state.routedCommits.includes(key)) return;
		this.#state.routedCommits.push(key);
		if (this.#state.routedCommits.length > ROUTED_COMMITS_MAX) {
			this.#state.routedCommits.splice(0, this.#state.routedCommits.length - ROUTED_COMMITS_MAX);
		}
		this.#save();
	}

	/** Records an authenticated MCP `roam_send` post in memory so its commit cannot echo back into AGY. */
	recordMcpSend(roamSession: SessionId, person: PersonId, text: string): string {
		this.#pruneMcpSends();
		const id = randomUUID();
		this.#mcpSends.push({ id, roamSession, person, text, createdAt: Date.now() });
		if (this.#mcpSends.length > MCP_SEND_MAX) {
			this.#mcpSends.splice(0, this.#mcpSends.length - MCP_SEND_MAX);
		}
		return id;
	}

	/** Removes an MCP `roam_send` echo marker when the send failed before committing. */
	dropMcpSend(id: string): void {
		const idx = this.#mcpSends.findIndex((item) => item.id === id);
		if (idx >= 0) this.#mcpSends.splice(idx, 1);
	}

	/** Consumes one matching authenticated MCP `roam_send` echo marker, returning whether a match was found. */
	consumeMcpSend(roamSession: SessionId, person: PersonId, text: string): boolean {
		this.#pruneMcpSends();
		const idx = this.#mcpSends.findIndex(
			(item) => item.roamSession === roamSession && item.person === person && item.text === text,
		);
		if (idx < 0) return false;
		this.#mcpSends.splice(idx, 1);
		return true;
	}

	/** Evicts expired MCP `roam_send` echo markers. */
	#pruneMcpSends(): void {
		const cutoff = Date.now() - MCP_SEND_TTL_MS;
		while (this.#mcpSends.length > 0 && this.#mcpSends[0]!.createdAt < cutoff) {
			this.#mcpSends.shift();
		}
	}

	/** Persists the custom `--agent` name bound to `agyConversationId` so cold-resumes stay off ACP. */
	recordConversationAgent(agyConversationId: string, agent: string): string {
		assertSafeConversationId(agyConversationId);
		assertSafeAgentName(agent);
		this.#state.conversationAgents[agyConversationId] = agent;
		this.#save();
		return agent;
	}

	/** Returns the custom `--agent` name bound to `agyConversationId`, or `null` for default AGY conversations. */
	agentOf(agyConversationId: string): string | null {
		assertSafeConversationId(agyConversationId);
		return Object.hasOwn(this.#state.conversationAgents, agyConversationId)
			? this.#state.conversationAgents[agyConversationId]!
			: null;
	}

	/** Registers or replaces a turn-ended watch subscription for `(agyConversationId, roamSession)`. */
	watch(args: {
		agyConversationId: string;
		roamSession: SessionId;
		conversation?: WatchEntry["conversation"];
		mode: WatchMode;
		message?: string;
	}): WatchEntry {
		assertSafeConversationId(args.agyConversationId);
		// Replace any existing watch for the same pair while preserving the persistent anti-loop turn counter. One that
		// waits with a message stands beside it: the two are for different turns.
		this.#state.watches = this.#state.watches.filter(
			(w) =>
				w.agyConversationId !== args.agyConversationId ||
				w.roamSession !== args.roamSession ||
				w.message !== args.message,
		);
		const turns = this.#state.pairTurns[pairKey(args.agyConversationId, args.roamSession)] ?? 0;
		const entry: WatchEntry = {
			id: randomUUID(),
			agyConversationId: args.agyConversationId,
			roamSession: args.roamSession,
			...(args.conversation === undefined ? {} : { conversation: args.conversation }),
			mode: args.mode,
			...(args.message === undefined ? {} : { message: args.message }),
			turns,
			capped: turns >= TURNS_MAX,
			createdAt: epochNow(),
		};
		this.#state.watches.push(entry);
		this.#save();
		return entry;
	}

	/** Removes watches for `agyConversationId` (optionally scoped to one `roamSession`) and returns how many were removed. */
	unwatch(agyConversationId: string, roamSession?: SessionId): number {
		assertSafeConversationId(agyConversationId);
		const before = this.#state.watches.length;
		this.#state.watches = this.#state.watches.filter((w) => {
			if (w.agyConversationId !== agyConversationId) return true;
			if (roamSession !== undefined && w.roamSession !== roamSession) return true;
			return false;
		});
		const removed = before - this.#state.watches.length;
		if (removed > 0) this.#save();
		return removed;
	}

	/** Lists current watch subscriptions with live pair turn counts, optionally filtered to one AGY conversation. */
	listWatches(agyConversationId?: string): WatchEntry[] {
		const hydrate = (w: WatchEntry): WatchEntry => {
			const turns = this.#state.pairTurns[pairKey(w.agyConversationId, w.roamSession)] ?? w.turns;
			return { ...w, turns, capped: turns >= TURNS_MAX };
		};
		if (agyConversationId === undefined) return this.#state.watches.map(hydrate);
		assertSafeConversationId(agyConversationId);
		return this.#state.watches.filter((w) => w.agyConversationId === agyConversationId).map(hydrate);
	}

	/** Drops one watch by id. */
	dropWatch(watchId: string): void {
		this.#claimedWatches.delete(watchId);
		this.#state.watches = this.#state.watches.filter((w) => w.id !== watchId);
		this.#save();
	}

	/** Opens a run for `agyConversationId`, replacing its previous one, together with the watches of its prompt. */
	openRun(
		agyConversationId: string,
		host: AgyRun["host"],
		options: { startedAt?: AgyRun["startedAt"]; watches?: readonly RunWatch[] } = {},
	): AgyRun {
		assertSafeConversationId(agyConversationId);
		for (const watch of options.watches ?? []) this.watch({ agyConversationId, ...watch });
		const run: AgyRun = {
			id: randomUUID(),
			agyConversationId,
			host,
			startedAt: options.startedAt ?? epochNow(),
		};
		this.#state.runs[agyConversationId] = run;
		this.#save();
		return run;
	}

	/** Opens a run for work found under way, unless there is one already, even one being settled. */
	adoptRun(agyConversationId: string, host: AgyRun["host"]): void {
		if (!Object.hasOwn(this.#state.runs, agyConversationId)) this.openRun(agyConversationId, host);
	}

	/** Lists the runs nobody is settling yet. */
	openRuns(): AgyRun[] {
		return Object.values(this.#state.runs).filter((run) => !this.#takenRuns.has(run.id));
	}

	/** Takes the conversation's open run and the watches its outcome goes to (see the contract). */
	takeOutcome(
		agyConversationId: string,
		options: { runId?: string; except?: SessionId; evenCapped?: boolean } = {},
	): { run: AgyRun | null; watches: WatchEntry[]; capped: number } {
		const { runId, except, evenCapped = false } = options;
		const run = this.openRuns().find((open) => open.agyConversationId === agyConversationId) ?? null;
		if (runId !== undefined && run?.id !== runId) return { run: null, watches: [], capped: 0 };
		if (run !== null) this.#takenRuns.add(run.id);
		// Work that the supervisor ends still stands as "working" in the hook's and maybe AGY's records, for good. Left
		// like that it would hold back every later message. In this step, so no newer turn's record can be overwritten.
		if (runId !== undefined) recordRest(this.#dir, agyConversationId);
		// A message that has left the inbox was taken by this turn, so its outcome is the answer to that too.
		const inbox = new Set(this.readInbox(agyConversationId).map(({ id }) => id));
		for (const { id, message, roamSession, conversation, mode } of this.listWatches(agyConversationId)) {
			if (message === undefined || inbox.has(message)) continue;
			this.dropWatch(id);
			this.watch({ agyConversationId, roamSession, conversation, mode });
		}
		const free = this.listWatches(agyConversationId).filter(
			(w) => w.message === undefined && !this.#claimedWatches.has(w.id) && w.roamSession !== except,
		);
		const watches = free.filter((w) => evenCapped || w.turns < TURNS_MAX);
		// Consume completed cap-blocked `once` watches so they cannot revive on an unrelated later turn after a reset;
		// `every_turn` watches stay registered (capped) and `evenCapped` give-up watches are never skipped.
		const skipped = free.filter((w) => !evenCapped && w.turns >= TURNS_MAX);
		for (const w of skipped) {
			if (w.mode === "once") this.dropWatch(w.id);
		}
		for (const w of watches) if (w.mode === "once") this.#claimedWatches.add(w.id);
		return { run, watches, capped: skipped.length };
	}

	/** Remembers the person Gemini is signed in as. */
	recordGemini(person: PersonId): void {
		if (this.#state.geminiPerson === person) return;
		this.#state.geminiPerson = person;
		this.#save();
	}

	/** The person Gemini is signed in as, if known. */
	geminiPerson(): PersonId | null {
		return this.#state.geminiPerson ?? null;
	}

	/** Forgets run `runId`, but not a newer run that replaced it meanwhile. */
	closeRun(runId: string): void {
		this.#takenRuns.delete(runId);
		const run = Object.values(this.#state.runs).find((open) => open.id === runId);
		if (run === undefined) return;
		delete this.#state.runs[run.agyConversationId];
		this.#save();
	}

	/** Increments the persistent pair turn count after delivery (also across `once` watches) so ping-pong caps at `TURNS_MAX`. */
	markDelivered(
		watchId: string,
		agyConversationId?: string,
		roamSession?: SessionId,
	): { kept: boolean; capped: boolean } {
		this.#claimedWatches.delete(watchId);
		const idx = this.#state.watches.findIndex((w) => w.id === watchId);
		const current = idx >= 0 ? this.#state.watches[idx]! : undefined;
		const cid = current?.agyConversationId ?? agyConversationId;
		const session = current?.roamSession ?? roamSession;
		if (cid === undefined || session === undefined) return { kept: false, capped: false };
		const key = pairKey(cid, session);
		const nextTurns = (this.#state.pairTurns[key] ?? current?.turns ?? 0) + 1;
		this.#state.pairTurns[key] = nextTurns;
		const capped = nextTurns >= TURNS_MAX;
		let kept = false;
		if (idx >= 0 && current !== undefined) {
			if (current.mode === "once") {
				this.#state.watches.splice(idx, 1);
			} else {
				this.#state.watches[idx] = { ...current, turns: nextTurns, capped };
				kept = true;
			}
		}
		// Keep any other watches for the same pair synchronized with the incremented counter.
		for (let i = 0; i < this.#state.watches.length; i++) {
			const w = this.#state.watches[i]!;
			if (w.agyConversationId === cid && w.roamSession === session) {
				this.#state.watches[i] = { ...w, turns: nextTurns, capped };
			}
		}
		this.#save();
		return { kept, capped };
	}

	/** Returns the current consecutive automated delivery count for `(agyConversationId, roamSession)`. */
	pairTurnsOf(agyConversationId: string, roamSession: SessionId): number {
		assertSafeConversationId(agyConversationId);
		return this.#state.pairTurns[pairKey(agyConversationId, roamSession)] ?? 0;
	}

	/** Resets consecutive automated turn counters for `roamSession` (optionally scoped to one AGY conversation). */
	resetPairTurns(roamSession: SessionId, agyConversationId?: string): void {
		let changed = false;
		if (agyConversationId !== undefined) {
			assertSafeConversationId(agyConversationId);
			const key = pairKey(agyConversationId, roamSession);
			if (key in this.#state.pairTurns) {
				delete this.#state.pairTurns[key];
				changed = true;
			}
		} else {
			const suffix = `::${roamSession}`;
			for (const key of Object.keys(this.#state.pairTurns)) {
				if (key.endsWith(suffix)) {
					delete this.#state.pairTurns[key];
					changed = true;
				}
			}
		}
		for (let i = 0; i < this.#state.watches.length; i++) {
			const w = this.#state.watches[i]!;
			if (w.roamSession !== roamSession) continue;
			if (agyConversationId !== undefined && w.agyConversationId !== agyConversationId) continue;
			if (w.turns !== 0 || w.capped === true) {
				this.#state.watches[i] = { ...w, turns: 0, capped: false };
				changed = true;
			}
		}
		if (changed) this.#save();
	}

	/** Removes routes, watches, and pair turn counters for a permanently deleted Pi Roam session. */
	forgetSession(session: SessionId): void {
		let changed = false;
		if (session in this.#state.routes) {
			delete this.#state.routes[session];
			changed = true;
		}
		const before = this.#state.watches.length;
		this.#state.watches = this.#state.watches.filter((w) => w.roamSession !== session);
		if (this.#state.watches.length !== before) changed = true;
		const suffix = `::${session}`;
		for (const key of Object.keys(this.#state.pairTurns)) {
			if (key.endsWith(suffix)) {
				delete this.#state.pairTurns[key];
				changed = true;
			}
		}
		const commitPrefix = `${session}:`;
		const commitsBefore = this.#state.routedCommits.length;
		this.#state.routedCommits = this.#state.routedCommits.filter((k) => !k.startsWith(commitPrefix));
		if (this.#state.routedCommits.length !== commitsBefore) changed = true;
		if (changed) this.#save();
	}

	/**
	 * Atomically enqueues a message in the conversation's hook inbox directory for `PreInvocation`/`Stop` pickup. Its
	 * `watch` is registered in the same step, so no hook can take the message before.
	 */
	enqueueInbox(args: {
		agyConversationId: string;
		fromSession?: SessionId;
		fromName: string;
		text: string;
		mode: InboxMode;
		watch?: RunWatch;
	}): InboxMessage {
		assertSafeConversationId(args.agyConversationId);
		const dir = join(this.#inboxRoot, args.agyConversationId);
		ensurePrivateDir(dir);
		const id = randomUUID();
		const createdAt = epochNow();
		const msg: InboxMessage = {
			id,
			agyConversationId: args.agyConversationId,
			...(args.fromSession === undefined ? {} : { fromSession: args.fromSession }),
			fromName: args.fromName,
			text: args.text,
			mode: args.mode,
			createdAt,
		};
		if (args.watch !== undefined) {
			this.watch({ agyConversationId: args.agyConversationId, ...args.watch, message: id });
		}
		// Lexicographic timestamp prefix keeps inbox drain strictly FIFO without scanning file contents first.
		const fileName = `${String(createdAt).padStart(16, "0")}-${id}.json`;
		writeAtomic(join(dir, fileName), `${JSON.stringify(msg)}\n`);
		return msg;
	}

	/** Reads pending inbox messages in FIFO order; when `ack` is true, claims and removes them atomically. */
	readInbox(agyConversationId: string, ack = false): InboxMessage[] {
		assertSafeConversationId(agyConversationId);
		const dir = join(this.#inboxRoot, agyConversationId);
		if (!existsSync(dir)) return [];
		const files = readdirSync(dir)
			.filter((name) => name.endsWith(".json") && !name.includes(".tmp.") && !name.includes(".claimed."))
			.sort();
		const messages: InboxMessage[] = [];
		for (const file of files) {
			const fullPath = join(dir, file);
			if (!ack) {
				try {
					messages.push(JSON.parse(readFileSync(fullPath, "utf8")) as InboxMessage);
				} catch {
					// A concurrent hook claim may remove the file mid-scan; skip vanished entries.
				}
				continue;
			}
			const claimed = this.#claimFile(fullPath);
			if (claimed !== null) messages.push(claimed);
		}
		return messages;
	}

	/**
	 * Atomically claims one specific pending inbox item by `messageId`, or returns `null` if already picked up. With
	 * `promote` its waiting watch goes (see the contract).
	 */
	claimInboxItem(agyConversationId: string, messageId: string, promote = false): InboxMessage | null {
		assertSafeConversationId(agyConversationId);
		const dir = join(this.#inboxRoot, agyConversationId);
		if (!existsSync(dir)) return null;
		const suffix = `-${messageId}.json`;
		const match = readdirSync(dir).find((name) => name.endsWith(suffix) && !name.includes(".claimed."));
		if (!match) return null;
		const claimed = this.#claimFile(join(dir, match));
		const waiting = this.#state.watches.find((w) => w.message === messageId);
		if (promote && claimed !== null && waiting !== undefined) this.dropWatch(waiting.id);
		return claimed;
	}

	/** Returns the persisted circuit breaker state. */
	getCircuit(): CircuitState {
		return { ...this.#state.circuit };
	}

	/** Persistently latches ACP disabled on first refusal; never auto-resets across restarts. */
	tripCircuit(reason: string): CircuitState {
		if (!this.#state.circuit.acpDisabled) {
			this.#state.circuit = {
				...this.#state.circuit,
				acpDisabled: true,
				trippedAt: Date.now(),
				reason: reason.slice(0, 2_000),
			};
			this.#save();
		}
		return this.getCircuit();
	}

	/** Manually clears the one-strike latch so ACP may be used again after an explicit owner decision. */
	resetCircuit(): CircuitState {
		this.#state.circuit = {
			acpDisabled: false,
			transportOverride: this.#state.circuit.transportOverride,
		};
		this.#save();
		return this.getCircuit();
	}

	/** Updates transport preference (`auto`, `acp`, or `tmux`); a latched `acpDisabled` still forces `tmux`. */
	setTransportOverride(override: TransportOverride): CircuitState {
		this.#state.circuit = {
			...this.#state.circuit,
			transportOverride: override,
		};
		this.#save();
		return this.getCircuit();
	}

	/** Atomically renames, reads, and unlinks one inbox file so concurrent readers never double-deliver. */
	#claimFile(fullPath: string): InboxMessage | null {
		const claimed = `${fullPath}.claimed.${process.pid}.${randomUUID()}`;
		try {
			renameSync(fullPath, claimed);
		} catch {
			return null;
		}
		try {
			return JSON.parse(readFileSync(claimed, "utf8")) as InboxMessage;
		} finally {
			try {
				unlinkSync(claimed);
			} catch {
				// Already removed.
			}
		}
	}
}

/** Serves the server-local `EmbassyStore` on `host`. */
export function serveEmbassyStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(EmbassyStore, (_params, self) => {
		const runtime = self.registry(ServerRuntime);
		let store: EmbassyFileStore | undefined;
		const getStore = () => {
			store ??= new EmbassyFileStore(resolveEmbassyDir(runtime.value.dataDir));
			return store;
		};
		return {
			recordRoute: async ({ roamSession, agyConversationId }) =>
				getStore().recordRoute(roamSession, agyConversationId),
			clearRoutesForConversation: async ({ agyConversationId }) =>
				getStore().clearRoutesForConversation(agyConversationId),
			routeOf: async ({ roamSession }) => getStore().routeOf(roamSession),
			routeCount: async () => getStore().routeCount(),
			hasRoutedCommit: async ({ key }) => getStore().hasRoutedCommit(key),
			recordRoutedCommit: async ({ key }) => {
				getStore().recordRoutedCommit(key);
				return null;
			},
			recordMcpSend: async ({ roamSession, person, text }) => getStore().recordMcpSend(roamSession, person, text),
			dropMcpSend: async ({ id }) => {
				getStore().dropMcpSend(id);
				return null;
			},
			consumeMcpSend: async ({ roamSession, person, text }) => getStore().consumeMcpSend(roamSession, person, text),
			recordConversationAgent: async ({ agyConversationId, agent }) =>
				getStore().recordConversationAgent(agyConversationId, agent),
			agentOf: async ({ agyConversationId }) => getStore().agentOf(agyConversationId),
			watch: async (args) => getStore().watch(args),
			unwatch: async ({ agyConversationId, roamSession }) => getStore().unwatch(agyConversationId, roamSession),
			listWatches: async ({ agyConversationId }) => getStore().listWatches(agyConversationId),
			dropWatch: async ({ watchId }) => {
				getStore().dropWatch(watchId);
				return null;
			},
			openRun: async ({ agyConversationId, host, startedAt, watches }) =>
				getStore().openRun(agyConversationId, host, { startedAt, watches }),
			adoptRun: async ({ agyConversationId, host }) => {
				getStore().adoptRun(agyConversationId, host);
				return null;
			},
			openRuns: async () => getStore().openRuns(),
			takeOutcome: async ({ agyConversationId, ...options }) => getStore().takeOutcome(agyConversationId, options),
			recordGemini: async ({ person }) => {
				getStore().recordGemini(person);
				return null;
			},
			geminiPerson: async () => getStore().geminiPerson(),
			closeRun: async ({ runId }) => {
				getStore().closeRun(runId);
				return null;
			},
			markDelivered: async ({ watchId, agyConversationId, roamSession }) =>
				getStore().markDelivered(watchId, agyConversationId, roamSession),
			pairTurnsOf: async ({ agyConversationId, roamSession }) =>
				getStore().pairTurnsOf(agyConversationId, roamSession),
			resetPairTurns: async ({ roamSession, agyConversationId }) => {
				getStore().resetPairTurns(roamSession, agyConversationId);
				return null;
			},
			forgetSession: async ({ session }) => {
				getStore().forgetSession(session);
				return null;
			},
			enqueueInbox: async (args) => getStore().enqueueInbox(args),
			readInbox: async ({ agyConversationId, ack }) => getStore().readInbox(agyConversationId, ack),
			claimInboxItem: async ({ agyConversationId, messageId, promote }) =>
				getStore().claimInboxItem(agyConversationId, messageId, promote),
			getCircuit: async () => getStore().getCircuit(),
			tripCircuit: async ({ reason }) => getStore().tripCircuit(reason),
			resetCircuit: async () => getStore().resetCircuit(),
			setTransportOverride: async ({ override }) => getStore().setTransportOverride(override),
		};
	});
}
