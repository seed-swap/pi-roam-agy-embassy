#!/usr/bin/env node
// Deterministic mock interactive `agy` TUI for testing TmuxTransport cold spawn/resume (-i) and warm bracketed paste.

import fs from "node:fs";
import path from "node:path";

const embassyDir = process.env.PI_ROAM_EMBASSY_DIR;
const logFile = process.env.MOCK_TMUX_LOG;
const args = process.argv.slice(2);

const convFlagIdx = args.indexOf("--conversation");
const cid = convFlagIdx >= 0 && args[convFlagIdx + 1] ? args[convFlagIdx + 1] : `tmux-mock-conv-${process.pid}`;
const initFlagIdx = args.indexOf("-i");
const initialPrompt = initFlagIdx >= 0 ? args[initFlagIdx + 1] : "";

function record(event) {
	if (logFile) {
		fs.appendFileSync(logFile, `${JSON.stringify({ cid, ...event })}\n`);
	}
}

record({ event: "launch", argv: args, cwd: process.cwd(), initialPrompt });

/** What keeps this agy from starting, if anything: it asks for `trust`, shows a screen but no hook event, or exits. */
const obstacle = process.env.MOCK_TUI_OBSTACLE;
if (obstacle === "trust") {
	// Screen of agy 1.6.4 in a folder it doesn't know. The preselected answer is "yes": any Enter would grant trust.
	process.stdout.write(
		`Accessing workspace:\r\n\r\n${process.cwd()}\r\n\r\nDo you trust the contents of this project?\r\n\r\nAntigravity CLI requires permission to read, edit, and execute files here.\r\n\r\n> Yes, I trust this folder\r\n  No, exit\r\n\r\n  ↑/↓ Navigate · enter Confirm\r\n`,
	);
}
if (obstacle === "silent") {
	const noise = Array.from({ length: 30 }, (_, i) => `old line ${i} ${"x".repeat(90)}`).join("\r\n");
	process.stdout.write(`${noise}\r\nPlease update agy to continue\r\n`);
}
if (obstacle === "exit") {
	process.stderr.write("no shared CLI server is running\n");
	process.exit(1);
}

// Simulate `SessionStart` hook writing active metadata, then `Stop` hook marking idle.
if (embassyDir && !obstacle) {
	const sessionsDir = path.join(embassyDir, "sessions");
	fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
	const sessionFile = path.join(sessionsDir, `${cid}.json`);
	const now = Date.now();
	fs.writeFileSync(
		sessionFile,
		JSON.stringify({
			conversationId: cid,
			cwd: process.cwd(),
			transcriptPath: "",
			modelName: "mock",
			status: "idle",
			startedAt: now,
			updatedAt: now,
		}),
		{ mode: 0o600 },
	);
}

// Enable raw mode + bracketed paste (matching real `agy` TUI) so `tmux paste-buffer -p` delivers ESC[200~...ESC[201~.
if (process.stdin.isTTY) {
	process.stdin.setRawMode(true);
	process.stdout.write("\x1b[?2004h");
}
let buf = "";
let flushTimer = null;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buf += chunk;
	if (flushTimer) clearTimeout(flushTimer);
	flushTimer = setTimeout(() => {
		const hadBracketed = buf.includes("\x1b[200~") && buf.includes("\x1b[201~");
		const cleaned = buf.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "").replaceAll("\r", "\n").trim();
		if (cleaned.length > 0) {
			record({ event: "pasted", bracketed: hadBracketed, text: cleaned });
			if (embassyDir) {
				// The hook of a turn that starts and ends at once.
				const file = path.join(embassyDir, "sessions", `${cid}.json`);
				const session = JSON.parse(fs.readFileSync(file, "utf8"));
				fs.writeFileSync(file, JSON.stringify({ ...session, updatedAt: Date.now() }));
			}
			buf = "";
		}
	}, 260);
});
