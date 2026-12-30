// Read-only discovery of Google Antigravity (`agy`) conversations: list, FTS search, transcript reads, and liveness.
// Never mutates AGY's database or credentials; falls back gracefully to `brain/*/.system_generated/logs/transcript*.jsonl`.

import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { checkValue, invalid } from "@earendil-works/pi-roam/v1";
import { type AgyAgentInfo, AgyAgentName, type AgyAgentScope, AgyConversationId } from "./contract.ts";

const execFileAsync = promisify(execFile);

/** One AGY conversation summary returned by `listAgyConversations`. */
export type AgyConversationSummary = {
	readonly conversationId: string;
	readonly title: string;
	readonly preview: string;
	readonly status: "active" | "idle";
	readonly workspaces: string[];
	readonly stepCount: number;
	readonly lastModified: string;
};

/** One AGY full-text search hit returned by `searchAgyConversations`. */
export type AgySearchHit = {
	readonly conversationId: string;
	readonly title: string;
	readonly snippet: string;
	readonly firstStep: number;
	readonly lastStep: number;
	readonly lastModified: string;
};

/** One chronological transcript message returned by `readAgyConversation`. */
export type AgyTranscriptMessage = {
	readonly stepIndex: number;
	readonly role: "user" | "assistant";
	readonly content: string;
	readonly createdAt: string;
};

/** Result of reading a chronological slice of one AGY conversation's transcript. */
export type AgyTranscriptWindow = {
	readonly conversationId: string;
	readonly messages: AgyTranscriptMessage[];
	readonly more: boolean;
	readonly totalMessages: number;
};

/** Hook-recorded liveness file written under `<embassyDir>/sessions/<cid>.json`. */
export type HookSessionState = {
	readonly conversationId: string;
	readonly cwd: string;
	readonly transcriptPath: string;
	readonly modelName: string;
	/** `background`: the turn ended while background tasks still ran; AGY sends no hook event if those tasks then die. */
	readonly status: "active" | "background" | "idle";
	readonly startedAt: number;
	readonly updatedAt: number;
	/** Set where Pi Roam, not the hook, recorded `idle`: nothing runs any more, but no turn reported its end. */
	readonly corrected?: true;
};

/** Statuses in `conversation_summaries.db` that indicate AGY is actively executing a turn. */
const ACTIVE_CASCADE_STATUSES = new Set([
	"CASCADE_RUN_STATUS_RUNNING",
	"CASCADE_RUN_STATUS_BUSY",
	"CASCADE_RUN_STATUS_CANCELING",
]);

/** Maximum age (10 min) for a hook `"active"` marker before treating it as stale if AGY crashed without firing Stop. */
const HOOK_ACTIVE_TTL_MS = 10 * 60 * 1_000;

/** Resolves AGY's local app data directory, honoring `PI_ROAM_AGY_HOME` for isolated tests. */
export function resolveAgyHome(): string {
	const override = process.env.PI_ROAM_AGY_HOME?.trim();
	return override && override.length > 0 ? override : join(homedir(), ".gemini", "antigravity-cli");
}

/** Resolves AGY's global customization directory (`~/.gemini/config`), honoring `PI_ROAM_AGY_CONFIG_DIR` for tests. */
export function resolveAgyConfigDir(): string {
	const override = process.env.PI_ROAM_AGY_CONFIG_DIR?.trim();
	return override && override.length > 0 ? override : join(homedir(), ".gemini", "config");
}

/** Workspace customization folder names scanned by Antigravity from `cwd` up to the repository root. */
const WORKSPACE_AGENT_DIRS = [".agents", ".agent", "_agents", "_agent"] as const;

/** Options for discovering available Antigravity custom agents via `agy agents`. */
export type ListAgyAgentsOptions = {
	/** Optional workspace directory to run `agy agents` in (defaults to `homedir()`). */
	readonly cwd?: string;
	/** Command binary to execute (defaults to `"agy"`; overridable in tests). */
	readonly command?: string;
	/** Extra leading args before `agents` (empty in production; used by test stubs). */
	readonly leadingArgs?: readonly string[];
	/** Override AGY home directory for read-only metadata enrichment. */
	readonly agyHome?: string;
	/** Override global AGY config directory for read-only metadata enrichment. */
	readonly configDir?: string;
};

/**
 * Lists all custom agents that `agy --agent <name>` accepts in `cwd`, using `agy agents` as the authoritative source
 * and enriching each discovered name with frontmatter `description`, `scope`, and `sourcePath` when readable on disk.
 */
export async function listAgyAgents(options: ListAgyAgentsOptions = {}): Promise<AgyAgentInfo[]> {
	const cwd = options.cwd?.trim() || homedir();
	if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
		throw invalid("args", `agy-embassy: cwd does not exist or is not a directory: ${cwd}`);
	}

	const command = options.command ?? "agy";
	const args = [...(options.leadingArgs ?? []), "agents"];
	// Ask the real `agy agents` CLI so manifests, workspace trust, and plugins match what `--agent` actually accepts.
	const { stdout } = await execFileAsync(command, args, { cwd, timeout: 10_000 });
	const names = parseAgyAgentsOutput(stdout);

	const agyHome = options.agyHome ?? resolveAgyHome();
	const configDir = options.configDir ?? resolveAgyConfigDir();
	const searchDirs = collectAgentSearchDirs(cwd, agyHome, configDir);
	return names.map((name) => enrichAgyAgent(name, searchDirs));
}

/** Parses `agy agents` stdout into deduplicated, validated custom agent names. */
export function parseAgyAgentsOutput(stdout: string): string[] {
	const lines = stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.length === 0) return [];

	// If `agy agents` prints an "Available agents:" header, read only the lines following it.
	const headerIdx = lines.findIndex((line) => /^available agents\s*:$/i.test(line));
	const candidateLines = headerIdx >= 0 ? lines.slice(headerIdx + 1) : lines;

	const seen = new Set<string>();
	const names: string[] = [];
	for (const line of candidateLines) {
		if (/^no\s+.*agents?\b/i.test(line)) continue;
		const token = line.replace(/^[-*•]\s+/, "").trim();
		if (checkValue(AgyAgentName, token) !== undefined) continue;
		if (seen.has(token)) continue;
		seen.add(token);
		names.push(token);
	}
	return names;
}

/** Builds ordered custom-agent lookup directories matching Antigravity precedence (workspace -> global -> plugins). */
function collectAgentSearchDirs(
	cwd: string,
	agyHome: string,
	configDir: string,
): Array<{ scope: AgyAgentScope; dir: string }> {
	const candidates: Array<{ scope: AgyAgentScope; dir: string }> = [];

	for (const ancestor of workspaceAncestors(cwd)) {
		for (const folder of WORKSPACE_AGENT_DIRS) {
			candidates.push({ scope: "workspace", dir: join(ancestor, folder, "agents") });
		}
	}
	candidates.push(
		{ scope: "global", dir: join(configDir, "agents") },
		{ scope: "global", dir: join(agyHome, "agents") },
		{ scope: "global", dir: join(dirname(configDir), "agents") },
	);
	for (const pluginsRoot of [join(configDir, "plugins"), join(agyHome, "builtin", "plugins")]) {
		if (!existsSync(pluginsRoot)) continue;
		try {
			for (const pluginName of readdirSync(pluginsRoot)) {
				candidates.push({ scope: "plugin", dir: join(pluginsRoot, pluginName, "agents") });
			}
		} catch {
			// Ignore unreadable plugin directories during read-only metadata enrichment.
		}
	}
	return candidates;
}

/** Locates an agent's `.md` definition across `searchDirs` to extract scope and frontmatter description. */
function enrichAgyAgent(name: string, searchDirs: readonly { scope: AgyAgentScope; dir: string }[]): AgyAgentInfo {
	for (const { scope, dir } of searchDirs) {
		for (const filePath of [join(dir, `${name}.md`), join(dir, name, "agent.md")]) {
			if (!existsSync(filePath)) continue;
			try {
				if (!statSync(filePath).isFile()) continue;
				const description = parseAgentFrontmatterDescription(readFileSync(filePath, "utf8"));
				return {
					name,
					...(description ? { description } : {}),
					scope,
					sourcePath: filePath,
				};
			} catch {
				return { name, scope, sourcePath: filePath };
			}
		}
	}

	return { name, scope: "unknown" };
}

/** Walks from `cwd` up to the enclosing `.git`/`.jj` repository root (or stops at `cwd` if not inside a repo). */
function workspaceAncestors(cwd: string): string[] {
	const start = resolve(cwd);
	const visited: string[] = [];
	let current = start;
	while (true) {
		visited.push(current);
		if (existsSync(join(current, ".git")) || existsSync(join(current, ".jj"))) {
			return visited;
		}
		const parent = dirname(current);
		if (parent === current) {
			// Not inside a VCS repo: only check `cwd` itself to avoid walking all the way to `/`.
			return [start];
		}
		current = parent;
	}
}

/** Extracts `description` from YAML frontmatter, supporting both inline values and multiline folded/literal blocks. */
function parseAgentFrontmatterDescription(markdown: string): string | undefined {
	const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	if (!match?.[1]) return undefined;
	const lines = match[1].split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const field = line.match(/^description\s*:\s*(.*)$/);
		if (!field) continue;
		const rest = field[1]!.trim();
		if (rest === "" || /^[>|][+-]?$/.test(rest)) {
			const block: string[] = [];
			for (let j = i + 1; j < lines.length; j++) {
				const next = lines[j]!;
				if (next.trim() === "") {
					block.push("");
					continue;
				}
				if (!/^\s+/.test(next)) break;
				block.push(next.trim());
			}
			const joined = block.join(" ").replace(/\s+/g, " ").trim();
			return joined || undefined;
		}
		const unquoted = rest.replace(/^["'](.*)["']$/, "$1").trim();
		return unquoted || undefined;
	}
	return undefined;
}

/** Reads a hook-recorded session file from `<embassyDir>/sessions/<conversationId>.json`, or `null` if absent. */
export function readHookSession(embassyDir: string, conversationId: string): HookSessionState | null {
	if (checkValue(AgyConversationId, conversationId) !== undefined) return null;
	const file = join(embassyDir, "sessions", `${conversationId}.json`);
	if (!existsSync(file)) return null;
	try {
		return JSON.parse(readFileSync(file, "utf8")) as HookSessionState;
	} catch {
		return null;
	}
}

/** Parses SQLite `last_modified_time` strings (`2026-12-24 22:00:00.123+00:00` or ISO) to epoch ms, or `0`. */
function parseDbTimeMs(raw: string | undefined): number {
	if (!raw) return 0;
	const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
	const ms = Date.parse(normalized);
	return Number.isFinite(ms) ? ms : 0;
}

/** What an AGY conversation is doing: a model turn, only waiting for its own background tasks, or nothing. */
export type AgyActivity = "turn" | "background" | "rest";

/** The liveness columns of one `conversation_summaries` row. */
type SummaryLiveness = {
	readonly status: string;
	readonly not_fully_idle: number;
	readonly killed: number;
	readonly last_modified_time: string;
};

/**
 * Combines the hook's record with AGY's summary row, either of which may be missing or behind the other.
 * Of the two, only the row notices a background task that died without a further turn.
 */
function resolveActivity(hook: HookSessionState | null, row: SummaryLiveness | undefined): AgyActivity {
	const rowActivity: AgyActivity =
		row === undefined || row.killed === 1
			? "rest"
			: ACTIVE_CASCADE_STATUSES.has(row.status)
				? "turn"
				: row.not_fully_idle === 1
					? "background"
					: "rest";
	if (hook === null) return rowActivity;
	const rowIsNewer = row !== undefined && parseDbTimeMs(row.last_modified_time) > hook.updatedAt;
	switch (hook.status) {
		case "active":
			// A turn that just started is in the hook's record before the row; an expired or overtaken marker is not proof.
			if (rowIsNewer || Date.now() - hook.updatedAt >= HOOK_ACTIVE_TTL_MS) return rowActivity;
			return "turn";
		case "background":
			return row === undefined ? "background" : rowActivity;
		case "idle":
			// Only a row updated after the hook's "idle" can speak of newer work.
			return rowIsNewer ? rowActivity : "rest";
	}
}

/** Reads what `conversationId` is doing and when it last gave a sign of life (epoch ms, `0`: never). */
export function observeAgyConversation(
	conversationId: string,
	embassyDir: string,
	agyHome = resolveAgyHome(),
): { activity: AgyActivity; lastSignAt: number } {
	const hook = readHookSession(embassyDir, conversationId);
	const row = readSummaryLiveness(conversationId, agyHome);
	return {
		activity: resolveActivity(hook, row),
		lastSignAt: Math.max(hook?.updatedAt ?? 0, parseDbTimeMs(row?.last_modified_time)),
	};
}

/** Returns whether `conversationId` is running a turn or waiting for its background tasks. */
export function isAgyConversationActive(
	conversationId: string,
	embassyDir: string,
	agyHome = resolveAgyHome(),
): boolean {
	return observeAgyConversation(conversationId, embassyDir, agyHome).activity !== "rest";
}

/** Reads one conversation's liveness columns from AGY's summaries DB, or `undefined` if it can't say. */
function readSummaryLiveness(conversationId: string, agyHome: string): SummaryLiveness | undefined {
	const dbPath = join(agyHome, "conversation_summaries.db");
	if (!existsSync(dbPath)) return undefined;
	try {
		using db = new DatabaseSync(dbPath, { readOnly: true });
		return db
			.prepare(
				`SELECT status, not_fully_idle, killed, last_modified_time FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`,
			)
			.get(conversationId) as SummaryLiveness | undefined;
	} catch {
		// AGY owns this file and may hold it locked; the hook's record then speaks alone.
		return undefined;
	}
}

/** One of the notices AGY leaves a conversation's agent, about its tasks among other things. */
type AgyNotice = { readonly at: number; readonly sender: string; readonly title: string; readonly content: string };

/** Strict pattern for an AGY background task name (`task-<digits>`). */
const SAFE_TASK_NAME = /^task-\d+$/;

/** Validates `conversationId` before any path construction inside AGY storage, rejecting dot segments and separators. */
function isSafeConversationId(conversationId: string): boolean {
	if (
		conversationId === "." ||
		conversationId === ".." ||
		conversationId.includes("/") ||
		conversationId.includes("\\")
	) {
		return false;
	}
	return checkValue(AgyConversationId, conversationId) === undefined;
}

/**
 * Walks `segments` strictly inside `base`, checking every component with `lstatSync` so no dot segment or symlinked
 * ancestor within the AGY tree is ever traversed.
 */
function resolveSafeDir(base: string, segments: readonly string[]): string | null {
	let current = base;
	for (const segment of segments) {
		if (segment === "" || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) {
			return null;
		}
		current = join(current, segment);
		const st = lstatSync(current, { throwIfNoEntry: false });
		// `lstatSync` reports `isDirectory() === false` for symlinks, rejecting symlinked ancestors cleanly.
		if (!st?.isDirectory()) return null;
	}
	return current;
}

/**
 * Reads metadata only (`lstatSync`) of a known AGY task log `<agyHome>/brain/<cid>/.system_generated/tasks/<name>.log`.
 * Rejects invalid ids, dot components, symlinked ancestors/leaf, and non-regular files; never reads file contents.
 */
export function statKnownTaskLog(
	conversationId: string,
	taskName: string,
	agyHome = resolveAgyHome(),
): AgyTaskLog | undefined {
	if (!isSafeConversationId(conversationId) || !SAFE_TASK_NAME.test(taskName)) return undefined;
	const tasksDir = resolveSafeDir(agyHome, ["brain", conversationId, ".system_generated", "tasks"]);
	if (tasksDir === null) return undefined;
	const path = join(tasksDir, `${taskName}.log`);
	const written = lstatSync(path, { throwIfNoEntry: false });
	if (!written?.isFile()) return undefined;
	return { path, writtenAt: written.mtimeMs, size: written.size, dev: written.dev, ino: written.ino };
}

/** Reads those notices, oldest first. AGY's message files are undocumented, so an unreadable one is skipped. */
function readNotices(conversationId: string, agyHome: string): AgyNotice[] {
	if (!isSafeConversationId(conversationId)) return [];
	const dir = resolveSafeDir(agyHome, ["brain", conversationId, ".system_generated", "messages"]);
	if (dir === null) return [];
	const found: AgyNotice[] = [];
	for (const file of readdirSync(dir)) {
		if (!file.endsWith(".json") || file === "read.json") continue;
		const fullPath = join(dir, file);
		if (!lstatSync(fullPath, { throwIfNoEntry: false })?.isFile()) continue;
		try {
			const message = JSON.parse(readFileSync(fullPath, "utf8")) as {
				timestamp?: string;
				sender?: string;
				content?: string;
				renderDetails?: { messageTitle?: string };
			};
			found.push({
				at: parseDbTimeMs(message.timestamp),
				sender: message.sender ?? "",
				title: message.renderDetails?.messageTitle ?? "",
				content: message.content ?? "",
			});
		} catch {
			// Half-written or changed format: skip this one.
		}
	}
	return found.sort((a, b) => a.at - b.at);
}

/** Explains why background tasks ended without a further turn, from AGY's notices (newest last). */
export function readCanceledTaskTitles(conversationId: string, sinceMs: number, agyHome = resolveAgyHome()): string[] {
	const canceled = ({ at, title }: AgyNotice) => title.endsWith("was canceled") && at >= sinceMs;
	return readNotices(conversationId, agyHome)
		.filter(canceled)
		.map(({ title }) => title);
}

/** Metadata of one known AGY task log file; contents are never read. */
export type AgyTaskLog = {
	readonly path: string;
	readonly writtenAt: number;
	readonly size: number;
	readonly dev: number;
	readonly ino: number;
};

/** A background task that AGY started and hasn't reported as ended. */
export type AgyTask = {
	/** Its name within the conversation, such as `task-12`. */
	readonly name: string;
	/** The command, or what else AGY calls it, in Gemini's words. */
	readonly description: string;
	/** Metadata of its known AGY task log when present as a regular file. */
	readonly log?: AgyTaskLog;
};

/** How AGY tells its agent that a tool goes on in the background; only a whole step of that form counts. */
const TASK_STARTED =
	/^Created At: [^\n]*\nTool is running as a background task with task id: ([\w-]+)\/(task-\d+)\nTask Description: ([\s\S]*?)\nTask logs are available at: /;

/** How the title of a task's last notice ends; repeating timers and long commands send others before. */
const TASK_ENDED = /(finished|was canceled|completed|Timer has expired)$/;

/**
 * Lists the background tasks AGY started in a conversation and hasn't reported as ended, oldest first. That isn't proof
 * that they run: an AGY that is killed reports nothing. Undocumented files, so a changed format only yields no tasks.
 */
export function readUnfinishedTasks(conversationId: string, agyHome = resolveAgyHome()): AgyTask[] {
	if (!isSafeConversationId(conversationId)) return [];
	const transcript = resolveTranscriptPath(agyHome, conversationId);
	if (transcript === null) return [];
	const steps: Array<{ at: number; content: string }> = [];
	for (const line of readFileSync(transcript, "utf8").split("\n")) {
		if (!line.includes("task-")) continue;
		try {
			const step = JSON.parse(line) as { type?: string; created_at?: string; content?: string };
			if (step.type === "GENERIC") steps.push({ at: parseDbTimeMs(step.created_at), content: step.content ?? "" });
		} catch {
			// Half-written line.
		}
	}
	const notices = readNotices(conversationId, agyHome);
	const tasks: AgyTask[] = [];
	for (const { at, content } of steps) {
		const [, owner, name, description] = TASK_STARTED.exec(content) ?? [];
		if (owner !== conversationId || name === undefined || description === undefined) continue;
		const id = `${owner}/${name}`;
		const ended =
			notices.some(({ sender, title }) => sender === id && TASK_ENDED.test(title)) ||
			notices.some(
				(notice) =>
					notice.sender === "system" &&
					notice.at >= at &&
					/background tasks have been stopped/.test(notice.content),
			) ||
			steps.some((step) => step.content.includes(`Task "${id}" cancelled.`));
		if (ended) continue;
		const log = statKnownTaskLog(conversationId, name, agyHome);
		tasks.push({ name, description, ...(log === undefined ? {} : { log }) });
	}
	return tasks;
}

/**
 * Caches pending task names per conversation behind a metadata-only stamp of the transcript and messages directory so
 * steady-state 5s supervisor sweeps only stat known task logs instead of re-reading and re-parsing full transcripts.
 */
export class PendingTaskLogCache {
	readonly #entries = new Map<string, { readonly stamp: string; readonly taskNames: readonly string[] }>();
	readonly #onScan?: (conversationId: string) => void;

	constructor(options: { readonly onScan?: (conversationId: string) => void } = {}) {
		this.#onScan = options.onScan;
	}

	/** Returns metadata of still-pending task logs for `conversationId`, re-scanning only when metadata invalidates. */
	readPendingLogs(
		conversationId: string,
		agyHome = resolveAgyHome(),
	): Array<{ readonly name: string; readonly log?: AgyTaskLog }> {
		if (!isSafeConversationId(conversationId)) return [];
		const stamp = this.#metadataStamp(conversationId, agyHome);
		const cached = this.#entries.get(conversationId);
		if (cached !== undefined && cached.stamp === stamp) {
			return cached.taskNames.map((name) => {
				const log = statKnownTaskLog(conversationId, name, agyHome);
				return log === undefined ? { name } : { name, log };
			});
		}
		this.#onScan?.(conversationId);
		const tasks = readUnfinishedTasks(conversationId, agyHome);
		this.#entries.set(conversationId, { stamp, taskNames: tasks.map((task) => task.name) });
		return tasks.map((task) => (task.log === undefined ? { name: task.name } : { name: task.name, log: task.log }));
	}

	/** Removes cached entries for conversations not in `activeConversationIds`. */
	retain(activeConversationIds: ReadonlySet<string>): void {
		for (const cid of this.#entries.keys()) {
			if (!activeConversationIds.has(cid)) this.#entries.delete(cid);
		}
	}

	/** Computes a metadata-only invalidation stamp from the transcript file and messages directory without file reads. */
	#metadataStamp(conversationId: string, agyHome: string): string {
		const transcript = resolveTranscriptPath(agyHome, conversationId);
		const tStat = transcript === null ? undefined : lstatSync(transcript, { throwIfNoEntry: false });
		const tPart = tStat?.isFile() ? `${transcript}|${tStat.dev}:${tStat.ino}:${tStat.size}:${tStat.mtimeMs}` : "none";

		const msgDir = resolveSafeDir(agyHome, ["brain", conversationId, ".system_generated", "messages"]);
		if (msgDir === null) return `${tPart}||none`;
		const dirStat = lstatSync(msgDir, { throwIfNoEntry: false });
		const files = readdirSync(msgDir)
			.filter((name) => name.endsWith(".json") && name !== "read.json")
			.sort();
		const msgParts = files.map((name) => {
			const st = lstatSync(join(msgDir, name), { throwIfNoEntry: false });
			return st?.isFile() ? `${name}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}` : `${name}:skip`;
		});
		return `${tPart}||${dirStat?.mtimeMs ?? 0}|${msgParts.join(",")}`;
	}
}

/** Lists AGY conversations sorted newest first, combining `conversation_summaries.db` (read-only) with hook state. */
export function listAgyConversations(
	options: { state?: "all" | "active" | "idle"; query?: string; limit?: number; includeSubagents?: boolean },
	embassyDir: string,
	agyHome = resolveAgyHome(),
): AgyConversationSummary[] {
	const stateFilter = options.state ?? "all";
	const query = options.query?.trim().toLowerCase() ?? "";
	const limit = Math.max(1, Math.min(200, options.limit ?? 30));
	const byId = new Map<string, AgyConversationSummary>();
	const liveness = new Map<string, SummaryLiveness>();

	// Primary source: AGY's read-only SQLite summary index (fast, zero subprocess spawn).
	const dbPath = join(agyHome, "conversation_summaries.db");
	if (existsSync(dbPath)) {
		try {
			using db = new DatabaseSync(dbPath, { readOnly: true });
			const where = options.includeSubagents ? "" : "WHERE non_top_level = 0";
			const rows = db
				.prepare(
					`SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, not_fully_idle, killed
					FROM conversation_summaries ${where}
					ORDER BY last_modified_time DESC`,
				)
				.all() as Array<{
				conversation_id: string;
				title: string;
				preview: string;
				step_count: number;
				last_modified_time: string;
				workspace_uris: string;
				status: string;
				not_fully_idle: number;
				killed: number;
			}>;
			for (const row of rows) {
				liveness.set(row.conversation_id, row);
				byId.set(row.conversation_id, {
					conversationId: row.conversation_id,
					title: row.title || "(untitled)",
					preview: row.preview || "",
					status: resolveActivity(null, row) === "rest" ? "idle" : "active",
					workspaces: parseWorkspaceUris(row.workspace_uris),
					stepCount: row.step_count ?? 0,
					lastModified: row.last_modified_time || "",
				});
			}
		} catch {
			// Fall through to brain/ + hook session scan if SQLite is locked or unreadable.
		}
	}

	// Merge fresh hook-recorded sessions (catches brand-new sessions before AGY flushes its summary DB).
	const sessionsDir = join(embassyDir, "sessions");
	if (existsSync(sessionsDir)) {
		for (const file of readdirSync(sessionsDir)) {
			if (!file.endsWith(".json") || file.includes(".tmp.")) continue;
			try {
				const hook = JSON.parse(readFileSync(join(sessionsDir, file), "utf8")) as HookSessionState;
				const active = resolveActivity(hook, liveness.get(hook.conversationId)) !== "rest";
				const existing = byId.get(hook.conversationId);
				if (existing) {
					byId.set(hook.conversationId, { ...existing, status: active ? "active" : "idle" });
				} else {
					byId.set(hook.conversationId, {
						conversationId: hook.conversationId,
						title: "(new session)",
						preview: "",
						status: active ? "active" : "idle",
						workspaces: hook.cwd ? [hook.cwd] : [],
						stepCount: 0,
						lastModified: new Date(hook.updatedAt).toISOString(),
					});
				}
			} catch {
				// Ignore transient/corrupted hook file.
			}
		}
	}

	// Fallback when neither summary DB nor hooks have entries: scan `brain/` transcript folders directly.
	if (byId.size === 0) {
		const brainDir = join(agyHome, "brain");
		if (existsSync(brainDir)) {
			for (const entry of readdirSync(brainDir)) {
				if (checkValue(AgyConversationId, entry) !== undefined) continue;
				const logPath = resolveTranscriptPath(agyHome, entry);
				if (!logPath) continue;
				const mtime = statSync(logPath).mtime.toISOString();
				byId.set(entry, {
					conversationId: entry,
					title: "(transcript)",
					preview: "",
					status: "idle",
					workspaces: [],
					stepCount: 0,
					lastModified: mtime,
				});
			}
		}
	}

	const filtered = [...byId.values()].filter((item) => {
		if (stateFilter !== "all" && item.status !== stateFilter) return false;
		if (query.length > 0) {
			const hay = `${item.title} ${item.preview} ${item.workspaces.join(" ")} ${item.conversationId}`.toLowerCase();
			if (!hay.includes(query)) return false;
		}
		return true;
	});

	filtered.sort((a, b) => b.lastModified.localeCompare(a.lastModified));
	return filtered.slice(0, limit);
}

/** Searches AGY conversations via `conversations_fts` (read-only), falling back to transcript scanning when absent. */
export function searchAgyConversations(
	options: { query: string; limit?: number },
	agyHome = resolveAgyHome(),
): AgySearchHit[] {
	const rawQuery = options.query.trim();
	if (rawQuery.length === 0) return [];
	const limit = Math.max(1, Math.min(50, options.limit ?? 15));

	const dbPath = join(agyHome, "conversation_summaries.db");
	if (existsSync(dbPath)) {
		const ftsQuery = toSafeFtsQuery(rawQuery);
		if (ftsQuery.length > 0) {
			try {
				using db = new DatabaseSync(dbPath, { readOnly: true });
				const rows = db
					.prepare(
						`SELECT conversation_id, title, chunk_first_step, chunk_last_step, last_modified_time,
							substr(snippet(conversations_fts, -1, '', '', '…', 24), 1, 300) AS snippet
						FROM conversations_fts
						WHERE conversations_fts MATCH ?
						ORDER BY rank, last_modified_time DESC
						LIMIT ?`,
					)
					.all(ftsQuery, limit) as Array<{
					conversation_id: string;
					title: string;
					chunk_first_step: number;
					chunk_last_step: number;
					last_modified_time: string;
					snippet: string;
				}>;
				return rows.map((r) => ({
					conversationId: r.conversation_id,
					title: r.title || "(untitled)",
					snippet: r.snippet || "",
					firstStep: r.chunk_first_step ?? 0,
					lastStep: r.chunk_last_step ?? 0,
					lastModified: r.last_modified_time || "",
				}));
			} catch {
				// Fall back to direct transcript substring scan if FTS schema differs or is locked.
			}
		}
	}

	// Fallback: case-insensitive scan over `brain/<cid>/.system_generated/logs/transcript*.jsonl`.
	const brainDir = join(agyHome, "brain");
	if (!existsSync(brainDir)) return [];
	const needle = rawQuery.toLowerCase();
	const hits: AgySearchHit[] = [];
	for (const cid of readdirSync(brainDir)) {
		if (checkValue(AgyConversationId, cid) !== undefined) continue;
		const logPath = resolveTranscriptPath(agyHome, cid);
		if (!logPath) continue;
		const messages = parseTranscriptMessages(logPath);
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i]!;
			const at = msg.content.toLowerCase().indexOf(needle);
			if (at < 0) continue;
			const start = Math.max(0, at - 60);
			const snippet = msg.content.slice(start, start + 240);
			hits.push({
				conversationId: cid,
				title: cid,
				snippet: start > 0 ? `…${snippet}` : snippet,
				firstStep: msg.stepIndex,
				lastStep: msg.stepIndex,
				lastModified: msg.createdAt,
			});
			break;
		}
		if (hits.length >= limit) break;
	}
	return hits;
}

/** Reads a chronological slice of user & assistant messages from one AGY conversation's transcript. */
export function readAgyConversation(
	options: { conversationId: string; before?: number; limit?: number },
	agyHome = resolveAgyHome(),
): AgyTranscriptWindow {
	if (checkValue(AgyConversationId, options.conversationId) !== undefined) {
		throw invalid("args", `agy-embassy: invalid AGY conversation id "${options.conversationId}"`);
	}
	const limit = Math.max(1, Math.min(100, options.limit ?? 20));
	const logPath = resolveTranscriptPath(agyHome, options.conversationId);
	if (!logPath) {
		return { conversationId: options.conversationId, messages: [], more: false, totalMessages: 0 };
	}
	const all = parseTranscriptMessages(logPath);
	const eligible = options.before === undefined ? all : all.filter((m) => m.stepIndex < options.before!);
	const more = eligible.length > limit;
	const slice = more ? eligible.slice(eligible.length - limit) : eligible;
	return {
		conversationId: options.conversationId,
		messages: slice,
		more,
		totalMessages: all.length,
	};
}

/** Resolves `transcript_full.jsonl` (preferred) or `transcript.jsonl` strictly inside AGY's non-symlinked brain dir. */
function resolveTranscriptPath(agyHome: string, conversationId: string): string | null {
	if (!isSafeConversationId(conversationId)) return null;
	const logsDir = resolveSafeDir(agyHome, ["brain", conversationId, ".system_generated", "logs"]);
	if (logsDir === null) return null;
	const full = join(logsDir, "transcript_full.jsonl");
	if (lstatSync(full, { throwIfNoEntry: false })?.isFile()) return full;
	const compact = join(logsDir, "transcript.jsonl");
	return lstatSync(compact, { throwIfNoEntry: false })?.isFile() ? compact : null;
}

/** Parses `USER_INPUT` and non-empty `PLANNER_RESPONSE` entries from an AGY JSONL transcript. */
function parseTranscriptMessages(logPath: string): AgyTranscriptMessage[] {
	const lines = readFileSync(logPath, "utf8").split("\n");
	const out: AgyTranscriptMessage[] = [];
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i]?.trim();
		if (!raw) continue;
		let entry: { type?: string; content?: unknown; step_index?: unknown; created_at?: unknown };
		try {
			entry = JSON.parse(raw);
		} catch {
			continue;
		}
		if (typeof entry.content !== "string" || entry.content.trim() === "") continue;
		if (entry.type !== "USER_INPUT" && entry.type !== "PLANNER_RESPONSE") continue;
		out.push({
			stepIndex: typeof entry.step_index === "number" ? entry.step_index : i,
			role: entry.type === "USER_INPUT" ? "user" : "assistant",
			content: entry.content,
			createdAt: typeof entry.created_at === "string" ? entry.created_at : "",
		});
	}
	return out;
}

/** Quotes each whitespace-separated term so raw punctuation never breaks SQLite FTS5 syntax. */
function toSafeFtsQuery(raw: string): string {
	return raw
		.replace(/\0/g, " ")
		.split(/\s+/)
		.map((tok) => tok.replace(/"/g, "").trim())
		.filter((tok) => tok.length > 0)
		.map((tok) => `"${tok}"`)
		.join(" ");
}

/** Parses `workspace_uris` JSON column into clean POSIX paths. */
function parseWorkspaceUris(raw: string): string[] {
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed
			.filter((u): u is string => typeof u === "string")
			.map((u) => (u.startsWith("file://") ? decodeURIComponent(u.slice("file://".length)) : u));
	} catch {
		return [];
	}
}
