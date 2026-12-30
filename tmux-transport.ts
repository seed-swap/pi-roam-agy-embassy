// Frictionless interactive `TmuxTransport` fallback: drives the real interactive `agy` TUI inside a dedicated `tmux`
// server without screen scraping (`-i` via 0600 temp file for zero-race cold spawn/resume even on 200 KiB prompts,
// bracketed paste for warm follow-ups, hooks + `transcript_full.jsonl` for structured output and mid-turn steering).

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { checkValue, invalid } from "@earendil-works/pi-roam/v1";
import { type AgyTransport, CONTAIN_WRAPPER_SH, detectContainSlice } from "./acp-transport.ts";
import { type HookSessionState, isAgyConversationActive, readHookSession } from "./agy-discovery.ts";
import { AgyAgentName } from "./contract.ts";

const execFileAsync = promisify(execFile);

/** Configuration for `TmuxTransport`. */
export type TmuxTransportOptions = {
	/** Directory where AGY hooks write `sessions/<cid>.json`. */
	readonly embassyDir: string;
	/** Dedicated tmux socket name (defaults to `"pi-roam-agy"` so a person's own tmux sessions stay untouched). */
	readonly socketName?: string;
	/** Managed tmux session name (defaults to `"embassy"`). */
	readonly sessionName?: string;
	/** Command binary to execute inside tmux (defaults to `"agy"`). */
	readonly command?: string;
	/** Whether to pass `--dangerously-skip-permissions` (true unless told otherwise). */
	readonly dangerouslySkipPermissions?: boolean;
	/** How long to wait for agy's hooks to report that a new window started its turn (defaults to 25s). */
	readonly spawnDiscoveryTimeoutMs?: number;
	/** Idle window reap delay in ms (defaults to 10 minutes). */
	readonly idleReapMs?: number;
	/** Maximum idle warm tmux windows kept simultaneously before LRU-reaping the oldest (defaults to 2). */
	readonly maxWarmIdle?: number;
	/** Systemd user slice to contain agy in (defaults to auto-detected `pitools.slice`; pass `false` to disable). */
	readonly containSlice?: string | false;
};

/** Tracks one open tmux window hosting an interactive `agy` TUI for a conversation. */
type ManagedWindow = {
	readonly windowId: string;
	readonly cwd: string;
	lastUsedAt: number;
	reapTimer?: NodeJS.Timeout;
};

/** How often a starting window is checked for a question or an exit; a look costs one tmux call. */
const SCREEN_CHECK_MS = 500;

/** How long a prompt pasted into an open window counts as not yet begun, at most. */
const PASTE_START_MS = 5_000;

/** How much of agy's screen an error may quote: enough for a message, little of a prompt that may be on it. */
const EXCERPT_LINES = 8;

/** Character limit of a quoted screen (see `EXCERPT_LINES`). */
const EXCERPT_CHARS = 500;

/** What a managed window shows, and whether the agy in it has exited. */
type WindowScreen = { readonly text: string; readonly exited: boolean };

/**
 * Whether `screen` is agy's folder trust question, which `--dangerously-skip-permissions` doesn't skip.
 * Asks for the question and its answers as lines of their own, so a conversation that quotes them doesn't match.
 */
export function isTrustQuestion(screen: string): boolean {
	return (
		/^\s*Do you trust the contents of this project\?\s*$/m.test(screen) && /^\s*[>❯]?\s*Yes, I trust/m.test(screen)
	);
}

/** The error for a folder agy asks about. The question's preselected answer is "yes", so no key may ever reach it. */
function untrustedFolder(cwd: string): Error {
	return new Error(
		`agy tmux: agy doesn't trust the folder ${cwd} yet and asks about it before it starts. The embassy never answers that question: a person has to start \`agy\` once in ${cwd} and accept it, then try again.`,
	);
}

/** Quotes the end of agy's screen for an error message. */
function screenExcerpt(text: string): string {
	const lines = text.split("\n").flatMap((line) => (line.trim() === "" ? [] : [line.trim()]));
	const excerpt = lines.slice(-EXCERPT_LINES).join("\n").slice(-EXCERPT_CHARS);
	return excerpt === "" ? "Its screen was empty." : `Its screen ended with:\n${excerpt}`;
}

/** POSIX-safe single-quote escaping for shell commands passed into `tmux`. */
function shellQuote(arg: string): string {
	return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Canonicalizes and validates `cwd` so symlinks or trailing slashes never break `SessionStart` matching. */
function canonicalizeDir(cwd: string): string {
	if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
		throw new Error(`agy tmux: cwd does not exist or is not a directory: ${cwd}`);
	}
	return realpathSync(cwd);
}

/** Safe canonicalization for hook-reported `cwd` strings (returns raw path if vanished). */
function tryRealpath(dir: string): string {
	try {
		return realpathSync(dir);
	} catch {
		return dir;
	}
}

/** Drives unmodified interactive `agy` TUI sessions inside a dedicated managed `tmux` server. */
export class TmuxTransport implements AgyTransport {
	readonly kind = "tmux" as const;
	readonly #embassyDir: string;
	readonly #socket: string;
	readonly #sessionName: string;
	readonly #command: string;
	readonly #skipPermissions: boolean;
	readonly #discoveryTimeoutMs: number;
	readonly #idleReapMs: number;
	readonly #maxWarmIdle: number;
	readonly #containSlice: string | undefined;
	readonly #windows = new Map<string, ManagedWindow>();
	/** Conversations that were handed a prompt whose turn hasn't begun: busy, so no second message joins in. */
	readonly #opening = new Set<string>();
	#spawnChain: Promise<unknown> = Promise.resolve();

	constructor(options: TmuxTransportOptions) {
		this.#embassyDir = options.embassyDir;
		this.#socket = options.socketName ?? "pi-roam-agy";
		this.#sessionName = options.sessionName ?? "embassy";
		this.#command = options.command ?? "agy";
		this.#skipPermissions = options.dangerouslySkipPermissions ?? true;
		this.#discoveryTimeoutMs = options.spawnDiscoveryTimeoutMs ?? 25_000;
		this.#idleReapMs = options.idleReapMs ?? 10 * 60 * 1_000;
		this.#maxWarmIdle = Math.max(0, options.maxWarmIdle ?? 2);
		this.#containSlice = options.containSlice === false ? undefined : (options.containSlice ?? detectContainSlice());
	}

	/**
	 * Spawns a new interactive `agy` session via `--server -i <prompt>` (optionally with `--agent <name>`, passing
	 * prompt via a private `0600` file to stay clear of tmux's 16 KiB IPC limit) and waits for `SessionStart` hook to
	 * report the new `conversationId`.
	 */
	async spawn(opts: {
		cwd: string;
		prompt: string;
		agent?: string;
	}): Promise<{ conversationId: string; status: "started" }> {
		const canonicalCwd = canonicalizeDir(opts.cwd);
		// Serialize spawns so two concurrent spawns in the same cwd never claim each other's new conversationId.
		const result = this.#spawnChain.then(() => this.#spawnSerialized(canonicalCwd, opts.prompt, opts.agent));
		this.#spawnChain = result.catch(() => {});
		return result;
	}

	/**
	 * Resumes an idle conversation: uses bracketed paste if its tmux window is already open, otherwise launches a fresh
	 * window with `--conversation <id> [--agent <name>] -i <prompt>` (zero startup race) and waits until its turn began.
	 */
	async resume(opts: {
		conversationId: string;
		cwd: string;
		prompt: string;
		agent?: string;
	}): Promise<{ conversationId: string; status: "started" }> {
		const canonicalCwd = canonicalizeDir(opts.cwd);
		// An older record of this conversation exists already, and Pi Roam corrects records itself; only an event of agy's
		// own hooks since the prompt proves a start, and with it that no trust question is open.
		const startedSince = (at: number) => {
			const hook = readHookSession(this.#embassyDir, opts.conversationId);
			return hook !== null && !hook.corrected && hook.updatedAt >= at ? opts.conversationId : null;
		};
		this.#opening.add(opts.conversationId);
		try {
			const existing = this.#windows.get(opts.conversationId);
			const screen = existing === undefined ? null : await this.#screen(existing.windowId);
			if (existing !== undefined && screen !== null && !screen.exited) {
				// The paste ends with Enter, which would accept the trust question.
				if (isTrustQuestion(screen.text)) throw untrustedFolder(canonicalCwd);
				existing.lastUsedAt = Date.now();
				this.#scheduleReap(opts.conversationId, existing);
				const pastedAt = Date.now();
				await this.#pastePrompt(existing.windowId, opts.prompt);
				// Usually a moment. If no turn shows, the supervisor finds out and says so.
				const deadline = Date.now() + PASTE_START_MS;
				while (startedSince(pastedAt) === null && Date.now() < deadline) {
					await new Promise((r) => setTimeout(r, 50));
				}
				return { conversationId: opts.conversationId, status: "started" };
			}
			// agy left this window: clear it away and start over in a new one.
			if (existing !== undefined) await this.close(opts.conversationId);
			await this.#launch(
				canonicalCwd,
				{ conversationId: opts.conversationId, prompt: opts.prompt, agent: opts.agent },
				startedSince,
			);
		} finally {
			this.#opening.delete(opts.conversationId);
		}
		return { conversationId: opts.conversationId, status: "started" };
	}

	/** Returns whether `conversationId` currently reports active execution via hook state or summaries DB. */
	isBusy(conversationId: string): boolean {
		return this.#opening.has(conversationId) || isAgyConversationActive(conversationId, this.#embassyDir);
	}

	/** Whether `conversationId` was handed a prompt whose turn hasn't begun yet. */
	isOpening(conversationId: string): boolean {
		return this.#opening.has(conversationId);
	}

	/** Whether a window of ours shows `conversationId`. */
	hasWindow(conversationId: string): boolean {
		return this.#windows.has(conversationId);
	}

	/** Lists managed conversations that currently report active execution. */
	busyConversations(): string[] {
		const out: string[] = [];
		for (const cid of this.#windows.keys()) {
			if (this.isBusy(cid)) out.push(cid);
		}
		return out;
	}

	/** Lists all managed conversation ids with an open tmux window. */
	warmConversations(): string[] {
		return [...this.#windows.keys()];
	}

	/** Immediately closes the warm tmux window for `conversationId`, freeing its RAM while keeping history on disk. */
	async close(conversationId: string): Promise<boolean> {
		const win = this.#windows.get(conversationId);
		if (!win) return false;
		this.#windows.delete(conversationId);
		if (win.reapTimer) clearTimeout(win.reapTimer);
		await this.#killWindow(win.windowId);
		return true;
	}

	/** Closes all managed tmux windows cleanly (conversations remain persisted in `agy server`). */
	async shutdown(): Promise<void> {
		for (const [, win] of this.#windows) {
			if (win.reapTimer) clearTimeout(win.reapTimer);
			await this.#killWindow(win.windowId);
		}
		this.#windows.clear();
		try {
			await this.#tmux(["kill-server"]);
		} catch {
			// Already stopped.
		}
	}

	/** Runs one serialized cold spawn and waits for `SessionStart` hook discovery. */
	async #spawnSerialized(
		canonicalCwd: string,
		prompt: string,
		agent?: string,
	): Promise<{ conversationId: string; status: "started" }> {
		const sessionsDir = join(this.#embassyDir, "sessions");
		mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
		const beforeIds = new Set(listSessionJsonFiles(sessionsDir));
		const conversationId = await this.#launch(canonicalCwd, { prompt, agent }, (launchedAt) =>
			this.#findNewConversationId(sessionsDir, beforeIds, canonicalCwd, launchedAt),
		);
		return { conversationId, status: "started" };
	}

	/**
	 * Opens a window and returns its conversation id once `started` sees agy's hooks report it, tracking the window.
	 * Otherwise closes the window and says what kept agy from starting: nobody else ever sees that screen.
	 */
	async #launch(
		canonicalCwd: string,
		args: { conversationId?: string; prompt: string; agent?: string },
		started: (launchedAt: number) => string | null,
	): Promise<string> {
		const launchedAt = Date.now();
		const { cmd, promptFile } = this.#buildLaunchCommand(args);
		let windowId: string | undefined;
		try {
			windowId = await this.#openWindow(canonicalCwd, cmd);
			const conversationId = await this.#waitForStart(windowId, canonicalCwd, () => started(launchedAt));
			this.#trackWindow(conversationId, windowId, canonicalCwd);
			return conversationId;
		} catch (error) {
			tryUnlink(promptFile);
			if (windowId !== undefined) await this.#killWindow(windowId);
			throw error;
		}
	}

	/** Waits until `started` names the conversation; fails at once when agy asks for trust or exits instead. */
	async #waitForStart(windowId: string, canonicalCwd: string, started: () => string | null): Promise<string> {
		const deadline = Date.now() + this.#discoveryTimeoutMs;
		let nextLookAt = 0;
		for (;;) {
			const conversationId = started();
			if (conversationId !== null) return conversationId;
			const timedOut = Date.now() >= deadline;
			if (timedOut || Date.now() >= nextLookAt) {
				nextLookAt = Date.now() + SCREEN_CHECK_MS;
				const screen = await this.#screen(windowId);
				if (screen !== null && isTrustQuestion(screen.text)) throw untrustedFolder(canonicalCwd);
				if (screen === null || screen.exited) {
					throw new Error(
						`agy tmux: agy exited in ${canonicalCwd} before it started a turn. ${screenExcerpt(screen?.text ?? "")}`,
					);
				}
				if (timedOut) {
					throw new Error(
						`agy tmux: launched interactive agy in ${canonicalCwd}, but its hooks reported no started turn within ${this.#discoveryTimeoutMs}ms. ${screenExcerpt(screen.text)}`,
					);
				}
			}
			await new Promise((r) => setTimeout(r, 100));
		}
	}

	/**
	 * Builds a short `sh -c` wrapper that reads the initial prompt from a private `0600` temp file, unlinks it, and
	 * `exec`s unmodified `agy --server [--agent <name>] ... -i "$prompt"` — bypassing tmux's 16 KiB IPC limit and
	 * keeping prompt text out of `ps`/`tmux list-panes`.
	 */
	#buildLaunchCommand(args: { conversationId?: string; prompt: string; agent?: string }): {
		cmd: string;
		promptFile: string;
	} {
		if (args.agent !== undefined && checkValue(AgyAgentName, args.agent) !== undefined) {
			throw invalid("args", `agy tmux: invalid custom agent name "${args.agent}"`);
		}
		const promptFile = join(tmpdir(), `pi-roam-agy-init-${process.pid}-${randomUUID().slice(0, 8)}.txt`);
		writeFileSync(promptFile, args.prompt, { mode: 0o600 });
		const agyArgs = [this.#command, "--server"];
		if (this.#skipPermissions) agyArgs.push("--dangerously-skip-permissions");
		else agyArgs.push("--mode", "auto");
		if (args.agent) agyArgs.push("--agent", args.agent);
		if (args.conversationId) agyArgs.push("--conversation", args.conversationId);
		const wrapper = 'f=$1; shift; p=$(cat "$f"); rm -f "$f"; exec "$@" -i "$p"';
		const cmd = ["sh", "-c", wrapper, "_", promptFile, ...agyArgs].map(shellQuote).join(" ");
		return { cmd, promptFile };
	}

	/** Opens a detached tmux window, handling concurrent first-session creation (`duplicate session`) cleanly. */
	async #openWindow(cwd: string, shellCommand: string): Promise<string> {
		try {
			const { stdout } = await this.#tmux([
				"new-window",
				"-d",
				"-P",
				"-F",
				"#{window_id}",
				"-t",
				this.#sessionName,
				"-c",
				cwd,
				shellCommand,
			]);
			return stdout.trim();
		} catch {
			// Session does not exist yet: start the tmux server inside `pitools.slice` (when active) so all TUI windows
			// live outside Pi's protected cgroup, falling back to `new-window` if a peer won the race.
			try {
				const { stdout } = await this.#tmux(
					[
						// Keep the last screen of an agy that exits; it is the only place that says why.
						"start-server",
						";",
						"set-option",
						"-g",
						"-w",
						"remain-on-exit",
						"on",
						";",
						"new-session",
						"-d",
						"-P",
						"-F",
						"#{window_id}",
						"-x",
						"120",
						"-y",
						"36",
						"-s",
						this.#sessionName,
						"-c",
						cwd,
						shellCommand,
					],
					true,
				);
				return stdout.trim();
			} catch (err) {
				if (String(err).includes("duplicate session")) {
					const { stdout } = await this.#tmux([
						"new-window",
						"-d",
						"-P",
						"-F",
						"#{window_id}",
						"-t",
						this.#sessionName,
						"-c",
						cwd,
						shellCommand,
					]);
					return stdout.trim();
				}
				throw err;
			}
		}
	}

	/** Delivers a multiline prompt into an already-open idle `agy` TUI window via bracketed paste + Enter. */
	async #pastePrompt(windowId: string, prompt: string): Promise<void> {
		const bufName = `emb-${randomUUID().slice(0, 8)}`;
		const tmpFile = join(tmpdir(), `pi-roam-agy-paste-${process.pid}-${bufName}.txt`);
		writeFileSync(tmpFile, prompt, { mode: 0o600 });
		try {
			await this.#tmux(["load-buffer", "-b", bufName, tmpFile]);
			await this.#tmux(["paste-buffer", "-p", "-d", "-b", bufName, "-t", windowId]);
			await new Promise((r) => setTimeout(r, 200));
			await this.#tmux(["send-keys", "-t", windowId, "Enter"]);
		} finally {
			tryUnlink(tmpFile);
		}
	}

	/** Finds a new untracked session that the `SessionStart` hook recorded for `canonicalCwd` since `launchedAt`. */
	#findNewConversationId(
		sessionsDir: string,
		beforeIds: ReadonlySet<string>,
		canonicalCwd: string,
		launchedAt: number,
	): string | null {
		for (const file of listSessionJsonFiles(sessionsDir)) {
			if (beforeIds.has(file)) continue;
			try {
				const data = JSON.parse(readFileSync(join(sessionsDir, file), "utf8")) as HookSessionState;
				if (!data.conversationId || this.#windows.has(data.conversationId)) continue;
				const matchesCwd = !data.cwd || tryRealpath(data.cwd) === canonicalCwd;
				if (data.startedAt >= launchedAt - 2_000 && matchesCwd) return data.conversationId;
			} catch {
				// File may still be landing; the next look finds it.
			}
		}
		return null;
	}

	/** Records a managed window and schedules idle reaping + LRU enforcement so idle TUIs don't accumulate in RAM. */
	#trackWindow(conversationId: string, windowId: string, cwd: string): void {
		const prev = this.#windows.get(conversationId);
		if (prev?.reapTimer) clearTimeout(prev.reapTimer);
		const entry: ManagedWindow = { windowId, cwd, lastUsedAt: Date.now() };
		this.#windows.set(conversationId, entry);
		this.#scheduleReap(conversationId, entry);
		this.#enforceIdleCap(conversationId);
	}

	/** Reaps least-recently-used idle windows when open idle windows exceed `maxWarmIdle`; never kills active turns. */
	#enforceIdleCap(keepConversationId?: string): void {
		const idle: Array<[string, ManagedWindow]> = [];
		for (const [cid, win] of this.#windows) {
			if (cid === keepConversationId) continue;
			if (!this.isBusy(cid)) idle.push([cid, win]);
		}
		if (idle.length <= this.#maxWarmIdle) return;
		idle.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
		const toReap = idle.length - this.#maxWarmIdle;
		for (let i = 0; i < toReap; i++) {
			const [cid, win] = idle[i]!;
			if (win.reapTimer) clearTimeout(win.reapTimer);
			void this.#killWindow(win.windowId);
			if (this.#windows.get(cid) === win) this.#windows.delete(cid);
		}
	}

	/** Resets the idle reap timer for `conversationId`; never kills a window while a turn is active. */
	#scheduleReap(conversationId: string, win: ManagedWindow): void {
		if (win.reapTimer) clearTimeout(win.reapTimer);
		win.reapTimer = setTimeout(() => {
			if (this.isBusy(conversationId)) {
				this.#scheduleReap(conversationId, win);
				return;
			}
			void this.#killWindow(win.windowId);
			if (this.#windows.get(conversationId) === win) this.#windows.delete(conversationId);
		}, this.#idleReapMs);
		win.reapTimer.unref();
	}

	/** Reads what `windowId` shows, or `null` when the window is gone. */
	async #screen(windowId: string): Promise<WindowScreen | null> {
		try {
			const { stdout: dead } = await this.#tmux(["display-message", "-p", "-t", windowId, "#{pane_dead}"]);
			// Some lines of history too: tmux scrolls the screen up to say that a pane is dead.
			const { stdout: text } = await this.#tmux(["capture-pane", "-p", "-J", "-S", "-5", "-t", windowId]);
			return { text, exited: dead.trim() === "1" };
		} catch {
			return null;
		}
	}

	/** Kills one managed tmux window cleanly, ignoring already-closed windows. */
	async #killWindow(windowId: string): Promise<void> {
		try {
			await this.#tmux(["kill-window", "-t", windowId]);
		} catch {
			// Window already closed.
		}
	}

	/** Executes one `tmux -L <socket>` command (inside `pitools.slice` when starting a new tmux server). */
	#tmux(args: readonly string[], contain = false): Promise<{ stdout: string; stderr: string }> {
		if (contain && this.#containSlice) {
			return execFileAsync(
				"/bin/sh",
				["-c", CONTAIN_WRAPPER_SH, "_", this.#containSlice, "tmux", "-L", this.#socket, ...args],
				{ timeout: 15_000 },
			);
		}
		return execFileAsync("tmux", ["-L", this.#socket, ...args], { timeout: 15_000 });
	}
}

/** Lists non-temp `.json` files in `sessionsDir`. */
function listSessionJsonFiles(sessionsDir: string): string[] {
	if (!existsSync(sessionsDir)) return [];
	return readdirSync(sessionsDir).filter((f) => f.endsWith(".json") && !f.includes(".tmp."));
}

/** Best-effort unlink for temporary prompt/paste files. */
function tryUnlink(filePath: string): void {
	try {
		unlinkSync(filePath);
	} catch {
		// Already removed.
	}
}
