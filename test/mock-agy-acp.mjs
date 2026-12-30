#!/usr/bin/env node
// Deterministic mock `agy acp` binary for testing AcpTransport compliance, lifecycle, and one-strike circuit tripping.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const LOG_FILE = process.env.MOCK_ACP_LOG;
const REFUSE_FILE = process.env.MOCK_ACP_REFUSE_FILE;

function record(event) {
	if (LOG_FILE) {
		fs.appendFileSync(LOG_FILE, `${JSON.stringify({ argv: process.argv.slice(2), ...event })}\n`);
	}
}

record({ event: "spawned", pid: process.pid, cwd: process.cwd() });

const HOOK = fileURLToPath(new URL("../hooks/agy-embassy-hook.mjs", import.meta.url));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const reply = (id, body) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);

/** Runs the real embassy hook as agy does, waiting for it. */
function hook(cid, event) {
	return new Promise((done) => {
		const child = spawn(process.execPath, [HOOK], { stdio: ["pipe", "ignore", "ignore"] });
		child.on("exit", done);
		child.stdin.end(
			JSON.stringify({ conversationId: cid, cwd: process.cwd(), transcriptPath: transcript(cid), ...event }),
		);
	});
}

const brain = (cid) => path.join(process.env.PI_ROAM_AGY_HOME, "brain", cid, ".system_generated");
const transcript = (cid) => path.join(brain(cid), "logs", "transcript_full.jsonl");

/** Appends one step to the conversation's transcript. */
function step(cid, type, content) {
	fs.mkdirSync(path.dirname(transcript(cid)), { recursive: true });
	const at = fs.existsSync(transcript(cid)) ? fs.readFileSync(transcript(cid), "utf8").split("\n").length : 1;
	const entry = { type, step_index: at, content, created_at: new Date().toISOString() };
	fs.appendFileSync(transcript(cid), `${JSON.stringify(entry)}\n`);
}

/** Records the start of a background task as agy does, with its log. */
function startTask(cid, name, command) {
	const log = path.join(brain(cid), "tasks", `${name}.log`);
	fs.mkdirSync(path.dirname(log), { recursive: true });
	fs.writeFileSync(log, "checking\n");
	const lines = [
		`Created At: ${new Date().toISOString()}`,
		`Tool is running as a background task with task id: ${cid}/${name}`,
		`Task Description: ${command}`,
		`Task logs are available at: file://${log}`,
	];
	step(cid, "GENERIC", lines.join("\n"));
}

let crashed = false;
/** The request of a prompt whose background task still runs; agy answers it when the task ends or a new prompt comes. */
let waiting = null;

/**
 * Plays a turn that ends while a background task runs, as recorded from agy 1.6.4. `ending`: the task `finishes` (agy
 * takes another turn), is `canceled` (it takes none and fires no hook), `hangs`, or agy's inner worker `crashes`.
 */
async function backgroundTurn(id, cid, prompt, ending) {
	step(cid, "USER_INPUT", prompt);
	await hook(cid, { hookEventName: "PreInvocation", invocationNum: 0 });
	startTask(cid, "task-2", "npm run check");
	step(cid, "PLANNER_RESPONSE", "Waiting for the check to finish.");
	waiting = id;
	await hook(cid, { hookEventName: "Stop", fullyIdle: false, terminationReason: "NO_TOOL_CALL" });
	if (ending === "hangs") return;
	await pause(Number(process.env.MOCK_ACP_TASK_MS || "300"));
	if (ending === "finishes") {
		await hook(cid, { hookEventName: "PreInvocation", invocationNum: 0 });
		step(cid, "PLANNER_RESPONSE", "The check passed: jade-otter");
		await hook(cid, { hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" });
	}
	if (ending === "canceled") {
		const dir = path.join(brain(cid), "messages");
		fs.mkdirSync(dir, { recursive: true });
		const notice = {
			priority: "MESSAGE_PRIORITY_LOW",
			timestamp: new Date().toISOString(),
			renderDetails: { messageTitle: "Run npm run check was canceled" },
		};
		fs.writeFileSync(path.join(dir, "notice.json"), JSON.stringify(notice));
	}
	if (ending === "crashes") {
		crashed = true;
		reply(id, {
			error: { code: -32603, message: "The Antigravity process serving this session exited unexpectedly" },
		});
	} else if (waiting === id) reply(id, { result: { stopReason: "end_turn" } });
	waiting = null;
}

const rl = readline.createInterface({ input: process.stdin });
let seq = 0;

rl.on("line", (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	record({ event: "rpc", method: msg.method, params: msg.params });

	if (msg.method === "initialize") {
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				result: { protocolVersion: 1, agentInfo: { name: "Mock ACP", version: "1.0.0" } },
			})}\n`,
		);
		return;
	}

	if (REFUSE_FILE && fs.existsSync(REFUSE_FILE)) {
		process.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				error: { code: 403, message: "PERMISSION_DENIED: Terms of Service refusal test" },
			})}\n`,
		);
		return;
	}

	if (msg.method === "session/new") {
		seq++;
		const sessionId =
			process.env.MOCK_ACP_UNIQUE_IDS === "1" ? `acp-mock-conv-${process.pid}-${seq}` : `acp-mock-conv-${seq}`;
		const newMs = Number(process.env.MOCK_ACP_NEW_MS || "0");
		setTimeout(() => reply(msg.id, { result: { sessionId } }), newMs);
		return;
	}

	if (msg.method === "session/load") {
		// Loading a long conversation takes agy a while.
		const loadMs = Number(process.env.MOCK_ACP_LOAD_MS || "0");
		setTimeout(() => reply(msg.id, { result: { sessionId: msg.params.sessionId } }), loadMs);
		return;
	}

	if (msg.method === "session/prompt") {
		const cid = msg.params.sessionId;
		const prompt = msg.params.prompt[0].text;
		if (crashed) return reply(msg.id, { error: { code: -32002, message: `Session not found: ${cid}` } });
		if (waiting !== null && process.env.MOCK_ACP_OLDER_FAILS)
			reply(waiting, { error: { code: 1, message: "superseded" } });
		else if (waiting !== null) reply(waiting, { result: { stopReason: "end_turn" } });
		waiting = null;
		const background = /^(?:\[Pi Roam message from .*\]:\n)?background task (finishes|canceled|hangs|crashes)/.exec(
			prompt,
		);
		if (background) return void backgroundTurn(msg.id, cid, prompt, background[1]);
		// Short delay so callers can observe busy state briefly before turn finishes.
		const delayMs = Number(process.env.MOCK_ACP_TURN_MS || "80");
		setTimeout(() => {
			process.stdout.write(
				`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n`,
			);
		}, delayMs);
		return;
	}

	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
});
