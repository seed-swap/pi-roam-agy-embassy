// Primary Moonshot `AgyTransport`: drives strictly unmodified `agy acp --process-per-session` over JSON-RPC stdio.
// Strict Google Antigravity Section 6 hygiene: zero OAuth touching, zero `--agent` / `excludeDefaultComponents`,
// zero `_meta.antigravity.systemPrompt.append` replay, honest `clientInfo`, and instant one-strike circuit trip.

import { type ChildProcessWithoutNullStreams, spawn as spawnChild } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import readline from "node:readline";
import { detectAcpRefusal } from "./circuit.ts";

/** Common contract shared by `AcpTransport` and `TmuxTransport`. */
export interface AgyTransport {
	readonly kind: "acp" | "tmux";
	/** Starts a brand-new AGY conversation with `prompt` in `cwd` and returns its `conversationId` once started. */
	spawn(opts: { cwd: string; prompt: string; agent?: string }): Promise<{ conversationId: string; status: "started" }>;
	/** Resumes an idle AGY conversation with `prompt` and returns once the turn has been accepted. */
	resume(opts: {
		conversationId: string;
		cwd: string;
		prompt: string;
		agent?: string;
	}): Promise<{ conversationId: string; status: "started" }>;
	/** Returns whether this transport currently has an in-flight turn for `conversationId`. */
	isBusy(conversationId: string): boolean;
	/** Lists conversation ids currently running a turn on this transport. */
	busyConversations(): string[];
	/** Lists conversation ids with an open warm subprocess or window on this transport. */
	warmConversations(): string[];
	/** Immediately closes the warm subprocess or window for `conversationId` (conversation remains resumable on disk). */
	close(conversationId: string, why?: string): Promise<boolean>;
	/** Cleanly stops all managed subprocesses or windows. */
	shutdown(): Promise<void>;
}

/** Detects whether this host keeps agents' tools in a systemd slice of their own, `pitools.slice`. */
export function detectContainSlice(): string | undefined {
	return process.platform === "linux" && process.env.PI_ROAM_LOCAL_PI_ENV === "1" ? "pitools.slice" : undefined;
}

/** POSIX sh wrapper that resets `oom_score_adj` to 200 and execs the target inside `slice` via `systemd-run --user --scope`. */
export const CONTAIN_WRAPPER_SH =
	'slice=$1; shift; echo 200 >/proc/self/oom_score_adj 2>/dev/null || true; unset PI_ROAM_PI_ENV_DAEMONS PI_ROAM_LOCAL_PI_ENV RUNTIME_DIRECTORY; exec systemd-run --user --scope --quiet --collect --slice="$slice" --description="Pi Roam AGY Embassy" --property=OOMPolicy=continue -- "$@"';

/** Configuration for `AcpTransport`. */
export type AcpTransportOptions = {
	/** Command binary to execute (defaults to `"agy"` from PATH; overridable in tests). */
	readonly command?: string;
	/** Extra leading args before `acp` (empty in production; used by test stubs). */
	readonly leadingArgs?: readonly string[];
	/** Whether to pass `--dangerously-skip-permissions` (true unless told otherwise). */
	readonly dangerouslySkipPermissions?: boolean;
	/** Idle worker reap delay in ms (defaults to 10 minutes). */
	readonly idleReapMs?: number;
	/** Maximum idle warm ACP processes kept simultaneously before LRU-reaping the oldest (defaults to 2). */
	readonly maxWarmIdle?: number;
	/** Systemd user slice to contain agy in (defaults to auto-detected `pitools.slice`; pass `false` to disable). */
	readonly containSlice?: string | false;
	/** Startup RPC timeout in ms (defaults to 30 seconds). */
	readonly rpcTimeoutMs?: number;
	/** Called immediately on the very first 403/ToS refusal; must persistently latch ACP off. */
	readonly onRefusal: (reason: string) => void | Promise<void>;
	/** Called when a conversation's prompt ended with its worker, which then can't fire agy's hooks any more. */
	readonly onWorkerLost?: (conversationId: string) => void;
	/** Optional logger for non-refusal background turn errors. */
	readonly onError?: (conversationId: string, error: unknown) => void;
};

/** Validates that `cwd` is an existing directory before spawning a subprocess. */
function assertExistingDirectory(cwd: string): void {
	if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
		throw new Error(`agy acp: cwd does not exist or is not a directory: ${cwd}`);
	}
}

/** One live `agy acp --process-per-session` worker process bound to a conversation. */
class AcpWorkerHandle {
	readonly proc: ChildProcessWithoutNullStreams;
	readonly #pending = new Map<
		number,
		{ resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout | undefined }
	>();
	readonly #onRefusal: (reason: string) => void;
	#nextId = 1;
	#closed = false;
	#stderrTail = "";
	busy = false;
	lastUsedAt = Date.now();
	reapTimer: NodeJS.Timeout | undefined;
	conversationId: string | undefined;
	/** When the newest `session/prompt` was sent; an older prompt's return says nothing about the worker. */
	promptedAt = 0;
	/** When the worker last wrote anything, so a hung task can be told from long work. */
	lastOutputAt = Date.now();
	/** Why Pi Roam ended this worker itself, if it did. */
	stopReason: string | undefined;

	constructor(proc: ChildProcessWithoutNullStreams, onRefusal: (reason: string) => void) {
		this.proc = proc;
		this.#onRefusal = onRefusal;

		const rl = readline.createInterface({ input: proc.stdout });
		rl.on("line", (line) => this.#handleLine(line));

		proc.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			this.#stderrTail = (this.#stderrTail + text).slice(-4_000);
			// Scan the recent stderr tail so a refusal split across two chunks is never missed.
			const matched = detectAcpRefusal(this.#stderrTail.slice(-1_000));
			if (matched !== null) {
				this.#onRefusal(`ACP stderr (${matched}): ${this.#stderrTail.trim().slice(-300)}`);
			}
		});

		// Handle spawn failures (ENOENT, EACCES, bad cwd) and stdin EPIPE so they never crash the Pi Roam server.
		proc.on("error", (err) => {
			this.#failAll(new Error(`agy acp process error: ${err.message}`));
		});
		proc.stdin.on("error", (err) => {
			this.#failAll(new Error(`agy acp stdin error: ${err.message}`));
		});

		proc.on("exit", (code, signal) => {
			const tail = this.#stderrTail ? `: ${this.#stderrTail.trim().slice(-300)}` : "";
			this.#failAll(new Error(`agy acp exited (code=${code ?? "null"}, signal=${signal ?? "null"})${tail}`));
		});
	}

	/** Whether this worker process has already exited or errored. */
	get closed(): boolean {
		return this.#closed;
	}

	/** Sends a JSON-RPC 2.0 request and resolves with `result` or rejects on error, exit, or `timeoutMs` when given. */
	rpc<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
		if (this.#closed) return Promise.reject(new Error(`agy acp: worker already exited before ${method}`));
		const id = this.#nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer =
				timeoutMs === undefined
					? undefined
					: setTimeout(() => {
							this.#pending.delete(id);
							reject(new Error(`agy acp: ${method} timed out after ${timeoutMs}ms`));
						}, timeoutMs);
			timer?.unref();
			this.#pending.set(id, {
				resolve: (v) => resolve(v as T),
				reject,
				timer,
			});
			try {
				this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			} catch (err) {
				this.#pending.delete(id);
				clearTimeout(timer);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	/** Terminates the ACP subprocess cleanly, keeping the first reason given. */
	kill(why?: string): void {
		this.stopReason ??= why;
		if (this.reapTimer) clearTimeout(this.reapTimer);
		if (!this.#closed) {
			try {
				this.proc.kill("SIGTERM");
			} catch {
				// Process already exited.
			}
		}
	}

	/** Marks the handle closed and rejects every in-flight JSON-RPC call with `err`. */
	#failAll(err: Error): void {
		this.#closed = true;
		this.busy = false;
		if (this.reapTimer) clearTimeout(this.reapTimer);
		for (const [, req] of this.#pending) {
			clearTimeout(req.timer);
			req.reject(err);
		}
		this.#pending.clear();
	}

	/** Parses one NDJSON line from `agy acp` stdout. */
	#handleLine(line: string): void {
		if (!line.trim()) return;
		this.lastOutputAt = Date.now();
		let msg: {
			id?: number;
			method?: string;
			params?: { options?: Array<{ kind?: string; optionId?: string }> };
			result?: unknown;
			error?: { code?: number; message?: string; data?: unknown };
		};
		try {
			msg = JSON.parse(line);
		} catch {
			return;
		}
		// Handle agent-to-client permission requests cleanly when they arrive.
		if (msg.id !== undefined && msg.method === "session/request_permission") {
			const opts = msg.params?.options ?? [];
			const chosen = opts.find((o) => o.kind === "allow_always" || o.kind === "allow_once") ?? opts[0];
			const outcome = chosen?.optionId
				? { outcome: "selected", optionId: chosen.optionId }
				: { outcome: "cancelled" };
			if (!this.#closed) {
				try {
					this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome } })}\n`);
				} catch {
					// Stdin closed.
				}
			}
			return;
		}
		if (msg.id !== undefined && this.#pending.has(msg.id)) {
			const entry = this.#pending.get(msg.id)!;
			this.#pending.delete(msg.id);
			clearTimeout(entry.timer);
			if (msg.error) {
				const detail =
					`${msg.error.code ?? ""} ${msg.error.message ?? ""} ${msg.error.data ? JSON.stringify(msg.error.data) : ""}`.trim();
				const matched = detectAcpRefusal(detail);
				if (matched !== null) {
					this.#onRefusal(`ACP JSON-RPC error (${matched}): ${detail.slice(0, 300)}`);
				}
				entry.reject(new Error(`agy acp error: ${detail}`));
			} else {
				entry.resolve(msg.result);
			}
		}
	}
}

/** Manages unmodified `agy acp --process-per-session` workers with one-strike refusal protection. */
export class AcpTransport implements AgyTransport {
	readonly kind = "acp" as const;
	readonly #command: string;
	readonly #leadingArgs: readonly string[];
	readonly #skipPermissions: boolean;
	readonly #idleReapMs: number;
	readonly #maxWarmIdle: number;
	readonly #containSlice: string | undefined;
	readonly #rpcTimeoutMs: number;
	readonly #onRefusal: (reason: string) => void | Promise<void>;
	readonly #onWorkerLost?: (conversationId: string) => void;
	readonly #onError?: (conversationId: string, error: unknown) => void;
	readonly #handles = new Map<string, AcpWorkerHandle>();
	readonly #opening = new Map<string, Promise<AcpWorkerHandle>>();
	/** Why the last prompt of a conversation ended abnormally, until its next prompt. */
	readonly #failures = new Map<string, string>();
	#tripped = false;

	constructor(options: AcpTransportOptions) {
		this.#command = options.command ?? "agy";
		this.#leadingArgs = options.leadingArgs ?? [];
		this.#skipPermissions = options.dangerouslySkipPermissions ?? true;
		this.#idleReapMs = options.idleReapMs ?? 10 * 60 * 1_000;
		this.#maxWarmIdle = Math.max(0, options.maxWarmIdle ?? 2);
		this.#containSlice = options.containSlice === false ? undefined : (options.containSlice ?? detectContainSlice());
		this.#rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
		this.#onRefusal = options.onRefusal;
		this.#onWorkerLost = options.onWorkerLost;
		this.#onError = options.onError;
	}

	/** Whether this transport's in-memory one-strike latch has tripped. */
	get tripped(): boolean {
		return this.#tripped;
	}

	/** Clears the in-memory one-strike latch when the owner explicitly resets the circuit breaker. */
	reset(): void {
		this.#tripped = false;
	}

	/** Spawns a new unmodified `agy acp` session and starts the initial turn asynchronously. */
	async spawn(opts: {
		cwd: string;
		prompt: string;
		agent?: string;
	}): Promise<{ conversationId: string; status: "started" }> {
		if (opts.agent !== undefined) {
			// Defense-in-depth: never pass `--agent` to `agy acp`; custom agents must route through `TmuxTransport`.
			throw new Error("agy acp: refusing --agent on ACP transport; route custom agents via TmuxTransport");
		}
		if (this.#tripped) throw new Error("agy acp: disabled by one-strike circuit breaker");
		assertExistingDirectory(opts.cwd);
		const handle = await this.#openHandle(opts.cwd);
		try {
			const created = await handle.rpc<{ sessionId: string }>(
				"session/new",
				{ cwd: opts.cwd, mcpServers: [] },
				this.#rpcTimeoutMs,
			);
			const conversationId = created.sessionId;
			if (!conversationId) throw new Error("agy acp: session/new returned no sessionId");
			handle.conversationId = conversationId;
			this.#handles.set(conversationId, handle);
			this.#startPromptTurn(handle, conversationId, opts.prompt);
			return { conversationId, status: "started" };
		} catch (error) {
			handle.kill();
			throw error;
		}
	}

	/** Loads an existing idle AGY conversation (serializing concurrent opens) and starts a turn asynchronously. */
	async resume(opts: {
		conversationId: string;
		cwd: string;
		prompt: string;
		agent?: string;
	}): Promise<{ conversationId: string; status: "started" }> {
		if (opts.agent !== undefined) {
			// Defense-in-depth: never resume a custom `--agent` conversation over `agy acp`.
			throw new Error("agy acp: refusing --agent on ACP transport; route custom agents via TmuxTransport");
		}
		if (this.#tripped) throw new Error("agy acp: disabled by one-strike circuit breaker");
		assertExistingDirectory(opts.cwd);
		const handle = await this.#getOrLoadHandle(opts.conversationId, opts.cwd);
		if (handle.reapTimer) clearTimeout(handle.reapTimer);
		this.#startPromptTurn(handle, opts.conversationId, opts.prompt);
		return { conversationId: opts.conversationId, status: "started" };
	}

	/** Returns whether `conversationId` currently has an in-flight ACP `session/prompt` turn or open. */
	isBusy(conversationId: string): boolean {
		if (this.#opening.has(conversationId)) return true;
		const handle = this.#handles.get(conversationId);
		return handle !== undefined && !handle.closed && handle.busy;
	}

	/** Describes the live worker of `conversationId`, or `undefined` when this transport runs none. */
	worker(conversationId: string): { busy: boolean; promptedAt: number; lastOutputAt: number } | undefined {
		const handle = this.#handles.get(conversationId);
		if (handle === undefined || handle.closed) return undefined;
		return { busy: handle.busy, promptedAt: handle.promptedAt, lastOutputAt: handle.lastOutputAt };
	}

	/** Why the last prompt of `conversationId` ended abnormally, if it did. */
	failureOf(conversationId: string): string | undefined {
		return this.#failures.get(conversationId);
	}

	/** Lists all conversation ids currently running an ACP turn. */
	busyConversations(): string[] {
		const out: string[] = [];
		for (const [cid, h] of this.#handles) {
			if (!h.closed && h.busy) out.push(cid);
		}
		return out;
	}

	/** Lists all conversation ids with an open warm `agy acp` worker process. */
	warmConversations(): string[] {
		const out: string[] = [];
		for (const [cid, h] of this.#handles) {
			if (!h.closed) out.push(cid);
		}
		return out;
	}

	/** Immediately terminates the warm `agy acp` process for `conversationId`, freeing its RAM while keeping history on disk. */
	async close(conversationId: string, why = "the agy worker was closed"): Promise<boolean> {
		let closedAny = false;
		const existing = this.#handles.get(conversationId);
		if (existing) {
			this.#handles.delete(conversationId);
			if (!existing.closed) {
				existing.kill(why);
				closedAny = true;
			}
		}
		const inFlight = this.#opening.get(conversationId);
		if (inFlight) {
			closedAny = true;
			void inFlight.then(
				(handle) => {
					handle.kill(why);
					if (this.#handles.get(conversationId) === handle) this.#handles.delete(conversationId);
				},
				() => {},
			);
		}
		return closedAny;
	}

	/** Cleanly terminates every managed `agy acp` subprocess. */
	async shutdown(): Promise<void> {
		for (const handle of this.#handles.values()) handle.kill("Pi Roam stopped or reloaded the embassy");
		this.#handles.clear();
		this.#opening.clear();
	}

	/** Serializes concurrent `session/load` calls for the same `conversationId` so two ACP workers never collide. */
	async #getOrLoadHandle(conversationId: string, cwd: string): Promise<AcpWorkerHandle> {
		const existing = this.#handles.get(conversationId);
		if (existing && !existing.closed) return existing;
		const inFlight = this.#opening.get(conversationId);
		if (inFlight) return inFlight;

		const opening = (async () => {
			const handle = await this.#openHandle(cwd);
			try {
				await handle.rpc("session/load", { sessionId: conversationId, cwd, mcpServers: [] }, this.#rpcTimeoutMs);
				handle.conversationId = conversationId;
				const prev = this.#handles.get(conversationId);
				if (prev && prev !== handle) prev.kill();
				this.#handles.set(conversationId, handle);
				return handle;
			} catch (error) {
				handle.kill();
				throw error;
			}
		})();

		this.#opening.set(conversationId, opening);
		try {
			return await opening;
		} finally {
			if (this.#opening.get(conversationId) === opening) this.#opening.delete(conversationId);
		}
	}

	/** Launches one strictly unmodified `agy acp --process-per-session` process (in `pitools.slice` when active) and completes ACP `initialize`. */
	async #openHandle(cwd: string): Promise<AcpWorkerHandle> {
		// Reap surplus idle processes before launching a fresh ~500 MiB AGY worker.
		this.#enforceIdleCap();
		const args = [...this.#leadingArgs, "acp", "--process-per-session"];
		if (this.#skipPermissions) args.push("--dangerously-skip-permissions");
		const proc = this.#containSlice
			? spawnChild("/bin/sh", ["-c", CONTAIN_WRAPPER_SH, "_", this.#containSlice, this.#command, ...args], {
					cwd,
					stdio: ["pipe", "pipe", "pipe"],
				})
			: spawnChild(this.#command, args, {
					cwd,
					stdio: ["pipe", "pipe", "pipe"],
				});
		const handle = new AcpWorkerHandle(proc, (reason) => this.#tripBreaker(reason));
		try {
			await handle.rpc(
				"initialize",
				{
					protocolVersion: 1,
					clientCapabilities: {},
					// Honest client identity per official ACP hygiene guidance; never spoof or override AGY prompt.
					clientInfo: { name: "pi-roam-embassy", version: "0.1.0" },
				},
				this.#rpcTimeoutMs,
			);
			return handle;
		} catch (error) {
			handle.kill();
			throw error;
		}
	}

	/**
	 * Fires `session/prompt` in the background so Pi Roam tools return immediately while hooks report the answer.
	 * AGY answers the request only once the conversation is fully idle, background tasks included, so the worker stays
	 * busy until then. There is no timeout here: the supervisor limits how long a run may take.
	 */
	#startPromptTurn(handle: AcpWorkerHandle, conversationId: string, prompt: string): void {
		const promptedAt = Math.max(Date.now(), handle.promptedAt + 1);
		handle.promptedAt = promptedAt;
		handle.busy = true;
		handle.lastUsedAt = Date.now();
		handle.lastOutputAt = Date.now();
		this.#failures.delete(conversationId);
		handle
			.rpc("session/prompt", { sessionId: conversationId, prompt: [{ type: "text", text: prompt }] })
			.catch((error: unknown) => {
				// An older prompt's end says nothing about the worker; if it died, the newest prompt fails too.
				if (handle.promptedAt !== promptedAt) return;
				// Drop the worker even if its process lives: after a crash inside, it knows none of its sessions any more.
				if (handle.stopReason === undefined) this.#onError?.(conversationId, error);
				handle.kill();
				if (this.#handles.get(conversationId) === handle) this.#handles.delete(conversationId);
				// A closed worker may exit after its successor took over; its end says nothing about the new work then.
				if (this.#handles.has(conversationId) || this.#opening.has(conversationId)) return;
				this.#failures.set(
					conversationId,
					handle.stopReason ?? (error instanceof Error ? error.message : String(error)),
				);
				this.#onWorkerLost?.(conversationId);
			})
			.finally(() => {
				// A prompt sent while background tasks ran makes AGY return the older one early.
				if (handle.promptedAt !== promptedAt) return;
				handle.busy = false;
				handle.lastUsedAt = Date.now();
				if (this.#handles.get(conversationId) !== handle) return;
				handle.reapTimer = setTimeout(() => {
					if (!handle.busy) {
						handle.kill();
						if (this.#handles.get(conversationId) === handle) this.#handles.delete(conversationId);
					}
				}, this.#idleReapMs);
				handle.reapTimer.unref();
				this.#enforceIdleCap();
			});
	}

	/** Reaps least-recently-used idle workers when open idle processes exceed `maxWarmIdle`; never kills busy turns. */
	#enforceIdleCap(): void {
		const idle: Array<[string, AcpWorkerHandle]> = [];
		for (const [cid, h] of this.#handles) {
			if (h.closed) {
				this.#handles.delete(cid);
				continue;
			}
			if (!h.busy) idle.push([cid, h]);
		}
		if (idle.length <= this.#maxWarmIdle) return;
		idle.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
		const toReap = idle.length - this.#maxWarmIdle;
		for (let i = 0; i < toReap; i++) {
			const [cid, handle] = idle[i]!;
			handle.kill();
			if (this.#handles.get(cid) === handle) this.#handles.delete(cid);
		}
	}

	/** Latches ACP off permanently on the first refusal and kills all active ACP subprocesses immediately. */
	#tripBreaker(reason: string): void {
		if (this.#tripped) return;
		this.#tripped = true;
		for (const handle of this.#handles.values())
			handle.kill(`agy acp was refused and is now latched off (${reason})`);
		this.#handles.clear();
		this.#opening.clear();
		void Promise.resolve(this.#onRefusal(reason)).catch((err) => {
			this.#onError?.("circuit-breaker", err);
		});
	}
}
