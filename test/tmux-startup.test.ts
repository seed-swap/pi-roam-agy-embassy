// What TmuxTransport does when the interactive agy doesn't start: it says why, soon, and never answers for a person.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isTrustQuestion, TmuxTransport } from "../tmux-transport.ts";

const execFileAsync = promisify(execFile);
const MOCK_TUI = fileURLToPath(new URL("./mock-agy-tui.mjs", import.meta.url));

/** Far above what the tests that must fail early need, so a slow machine can't make them pass by timing out. */
const LONG_WAIT_MS = 20_000;

let dir: string;
let socket: string;
let transport: TmuxTransport | undefined;

beforeEach(() => {
	chmodSync(MOCK_TUI, 0o755);
	dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-tmux-startup-")));
	mkdirSync(join(dir, "embassy", "sessions"), { recursive: true });
	socket = `agy-startup-${process.pid}-${Date.now()}`;
	process.env.PI_ROAM_EMBASSY_DIR = join(dir, "embassy");
	process.env.PI_ROAM_AGY_HOME = join(dir, "agy-home");
	process.env.MOCK_TMUX_LOG = join(dir, "tui.jsonl");
});

afterEach(async () => {
	await transport?.shutdown();
	transport = undefined;
	for (const key of ["PI_ROAM_EMBASSY_DIR", "PI_ROAM_AGY_HOME", "MOCK_TMUX_LOG", "MOCK_TUI_OBSTACLE"]) {
		delete process.env[key];
	}
	// tmux leaves the socket of a server that has ended.
	rmSync(join(process.env.TMUX_TMPDIR ?? "/tmp", `tmux-${process.getuid?.()}`, socket), { force: true });
	rmSync(dir, { recursive: true, force: true });
});

/** Makes the transport under test, whose agy meets `obstacle` when it starts. */
function transportWith(obstacle: "trust" | "silent" | "exit", timeoutMs: number): TmuxTransport {
	process.env.MOCK_TUI_OBSTACLE = obstacle;
	transport = new TmuxTransport({
		embassyDir: join(dir, "embassy"),
		socketName: socket,
		command: MOCK_TUI,
		spawnDiscoveryTimeoutMs: timeoutMs,
		containSlice: false,
	});
	return transport;
}

/** Runs `start`, which must fail, and returns its error message and how long it took. */
async function failure(start: () => Promise<unknown>): Promise<{ message: string; ms: number }> {
	const since = Date.now();
	const error = await start().then(
		() => assert.fail("agy must not count as started"),
		(thrown: Error) => thrown,
	);
	return { message: error.message, ms: Date.now() - since };
}

/** Lists what the mock agy saw: its launches and everything typed or pasted into it. */
function tuiEvents(): string[] {
	const lines = readFileSync(join(dir, "tui.jsonl"), "utf8").split("\n").filter(Boolean);
	return lines.map((line) => (JSON.parse(line) as { event: string }).event);
}

/** Counts the windows left open on the test's tmux server. */
async function openWindows(): Promise<number> {
	try {
		const { stdout } = await execFileAsync("tmux", ["-L", socket, "list-windows", "-a"]);
		return stdout.split("\n").filter(Boolean).length;
	} catch {
		return 0;
	}
}

describe("agy-embassy tmux startup", () => {
	it("fails a spawn in an untrusted folder at once, names the folder and what to do, and types nothing", async () => {
		const tmux = transportWith("trust", LONG_WAIT_MS);
		const { message, ms } = await failure(() => tmux.spawn({ cwd: dir, prompt: "Review this" }));
		assert.ok(message.includes(dir), message);
		assert.match(message, /a person has to start `agy` once/);
		assert.ok(ms < LONG_WAIT_MS / 2, `took ${ms}ms`);
		assert.deepEqual(tuiEvents(), ["launch"]);
		assert.equal(await openWindows(), 0);
	});

	it("fails a cold resume in an untrusted folder too, so a second message can't press Enter on the question", async () => {
		const tmux = transportWith("trust", LONG_WAIT_MS);
		// A finished earlier turn left its record; it must not pass for a start of this one.
		writeFileSync(
			join(dir, "embassy", "sessions", "conv-1.json"),
			JSON.stringify({ conversationId: "conv-1", cwd: dir, status: "idle", startedAt: 1, updatedAt: 1 }),
		);
		for (const prompt of ["First", "Second"]) {
			const { message } = await failure(() => tmux.resume({ conversationId: "conv-1", cwd: dir, prompt }));
			assert.match(message, /doesn't trust the folder/);
		}
		assert.deepEqual(tuiEvents(), ["launch", "launch"]);
		assert.deepEqual(tmux.warmConversations(), []);
		assert.equal(tmux.isBusy("conv-1"), false);
		assert.equal(await openWindows(), 0);
	});

	it("doesn't take Pi Roam's own correction of a record for a start", async () => {
		const tmux = transportWith("trust", LONG_WAIT_MS);
		// What `recordRest` writes when an older worker of the conversation dies while this window opens.
		writeFileSync(
			join(dir, "embassy", "sessions", "conv-1.json"),
			JSON.stringify({ conversationId: "conv-1", status: "idle", updatedAt: Date.now() + 60_000, corrected: true }),
		);
		const { message } = await failure(() => tmux.resume({ conversationId: "conv-1", cwd: dir, prompt: "Hello" }));
		assert.match(message, /doesn't trust the folder/);
	});

	it("quotes a short end of the screen when agy shows something but never starts", async () => {
		const tmux = transportWith("silent", 1_500);
		const { message } = await failure(() => tmux.spawn({ cwd: dir, prompt: "Hello" }));
		assert.match(message, /reported no started turn within 1500ms/);
		assert.match(message, /Please update agy to continue/);
		assert.doesNotMatch(message, /old line 0 /);
		assert.ok(message.length < 900, `${message.length} characters`);
		assert.equal(await openWindows(), 0);
	});

	it("reports an agy that exits instead of starting without waiting for the timeout", async () => {
		const tmux = transportWith("exit", LONG_WAIT_MS);
		const { message, ms } = await failure(() => tmux.spawn({ cwd: dir, prompt: "Hello" }));
		assert.match(message, /exited .* before it started a turn/);
		assert.match(message, /no shared CLI server is running/);
		assert.ok(ms < LONG_WAIT_MS / 2, `took ${ms}ms`);
	});

	it("tells the trust question from a conversation that talks about it", () => {
		assert.equal(
			isTrustQuestion('● It asks "Do you trust the contents of this project?" and waits.\n> Yes, I trust'),
			false,
		);
		assert.equal(isTrustQuestion("Do you trust the contents of this project?\n\n> Yes, I trust this folder"), true);
	});
});
