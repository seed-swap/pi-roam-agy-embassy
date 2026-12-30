#!/usr/bin/env node
// Standalone Antigravity (agy) lifecycle hook for the Pi Roam Embassy (`SessionStart`, `PreInvocation`, `Stop`).
// Reads config from `~/.gemini/config/agy-embassy.json` (0600) with env overrides (`PI_ROAM_EMBASSY_*`) and always fails
// open so an unavailable Pi Roam server never blocks an interactive AGY turn.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Timeout for posting turn completion back to Pi Roam so Stop never stalls AGY. */
const CALLBACK_TIMEOUT_MS = 3_000;

/** Safe conversation id regex matching `AgyConversationId` in `contract.ts`. */
const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** Loads hook configuration from JSON config file merged with explicit environment overrides. */
function loadConfig() {
	const configPath =
		process.env.PI_ROAM_EMBASSY_CONFIG?.trim() || path.join(os.homedir(), ".gemini", "config", "agy-embassy.json");
	let fileCfg = {};
	try {
		if (fs.existsSync(configPath)) {
			fileCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
		}
	} catch {
		fileCfg = {};
	}
	const defaultDir = path.join(os.homedir(), ".local", "share", "pi", "pis", "default", "server", "agy-embassy");
	return {
		embassyDir: process.env.PI_ROAM_EMBASSY_DIR?.trim() || fileCfg.embassyDir || defaultDir,
		embassyUrl: (process.env.PI_ROAM_EMBASSY_URL?.trim() || fileCfg.embassyUrl || "http://127.0.0.1:8799").replace(
			/\/+$/,
			"",
		),
		token: process.env.PI_ROAM_EMBASSY_TOKEN?.trim() || fileCfg.token || "",
	};
}

/** Atomically writes UTF-8 text to `filePath` (0600) so readers never observe partial JSON. */
function writeAtomic(filePath, content) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
	fs.writeFileSync(tmp, content, { mode: 0o600 });
	fs.renameSync(tmp, filePath);
}

/** Atomically claims and removes matching pending inbox messages for `conversationId` in FIFO order. */
function claimInbox(embassyDir, conversationId, modes) {
	if (!SAFE_ID.test(conversationId)) return [];
	const dir = path.join(embassyDir, "inbox", conversationId);
	if (!fs.existsSync(dir)) return [];
	const files = fs
		.readdirSync(dir)
		.filter((name) => name.endsWith(".json") && !name.includes(".tmp.") && !name.includes(".claimed."))
		.sort();
	const claimedMessages = [];
	for (const file of files) {
		const fullPath = path.join(dir, file);
		// Peek mode before claiming when filtering (e.g. PreInvocation mid-turn takes `steer` only).
		if (modes !== null) {
			try {
				const peek = JSON.parse(fs.readFileSync(fullPath, "utf8"));
				if (!modes.includes(peek.mode)) continue;
			} catch {
				continue;
			}
		}
		const claimPath = `${fullPath}.claimed.${process.pid}.${randomUUID()}`;
		try {
			fs.renameSync(fullPath, claimPath);
		} catch {
			continue;
		}
		try {
			claimedMessages.push(JSON.parse(fs.readFileSync(claimPath, "utf8")));
		} catch {
			// Skip corrupted item rather than stalling the agent turn.
		} finally {
			try {
				fs.unlinkSync(claimPath);
			} catch {
				// Already removed.
			}
		}
	}
	return claimedMessages;
}

/** Formats claimed inbox messages into one concise system-message block for Gemini. */
function formatInboxBlock(messages) {
	return messages
		.map((m) => {
			const origin = m.fromSession ? `${m.fromName} (Pi Roam session ${m.fromSession})` : m.fromName;
			return `[Pi Roam message from ${origin}]:\n${m.text}`;
		})
		.join("\n\n---\n\n");
}

/**
 * Extracts this turn's latest non-empty `PLANNER_RESPONSE.content` and its `step_index` from the AGY transcript.
 * Stops at the turn's user input: an older turn's answer must not be reported again (Pi Roam drops a repeated step).
 */
function extractFinalResponse(transcriptPath) {
	if (!transcriptPath || !fs.existsSync(transcriptPath)) {
		return { stepIndex: 0, content: "" };
	}
	const lines = fs.readFileSync(transcriptPath, "utf8").split("\n").filter(Boolean);
	let lastStep = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		let entry;
		try {
			entry = JSON.parse(lines[i]);
		} catch {
			continue;
		}
		if (typeof entry.step_index === "number") lastStep = Math.max(lastStep, entry.step_index);
		if (entry.type === "USER_INPUT") return { stepIndex: lastStep, content: "" };
		if (entry.type === "PLANNER_RESPONSE" && typeof entry.content === "string" && entry.content.trim() !== "") {
			let content = entry.content;
			// Fall back to sibling `transcript_full.jsonl` if the compact transcript truncated content.
			if (Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes("content")) {
				const fullPath = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
				if (fs.existsSync(fullPath)) {
					const fullLines = fs.readFileSync(fullPath, "utf8").split("\n").filter(Boolean);
					if (fullLines[i]) {
						try {
							const fullEntry = JSON.parse(fullLines[i]);
							if (typeof fullEntry.content === "string") content = fullEntry.content;
						} catch {
							// Keep compact content if full line fails to parse.
						}
					}
				}
			}
			const stepIndex = typeof entry.step_index === "number" && entry.step_index >= 0 ? entry.step_index : i;
			return { stepIndex, content };
		}
	}
	return { stepIndex: lines.length, content: "" };
}

/** Records session liveness metadata so the Embassy and `TmuxTransport` know conversation ids immediately. */
function recordSession(embassyDir, payload, status) {
	const cid = payload.conversationId;
	if (!cid || !SAFE_ID.test(cid)) return;
	const file = path.join(embassyDir, "sessions", `${cid}.json`);
	const now = Date.now();
	let prev = {};
	try {
		if (fs.existsSync(file)) prev = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		prev = {};
	}
	writeAtomic(
		file,
		`${JSON.stringify(
			{
				conversationId: cid,
				cwd: payload.cwd ?? prev.cwd ?? "",
				transcriptPath: payload.transcriptPath ?? prev.transcriptPath ?? "",
				modelName: payload.modelName ?? prev.modelName ?? "",
				status,
				startedAt: prev.startedAt ?? now,
				updatedAt: now,
			},
			null,
			2,
		)}\n`,
	);
}

/** Posts turn-ended payload to Pi Roam with a strict 3s timeout; fails open on network or server errors. */
async function postTurnEnded(cfg, body) {
	if (!cfg.token || !cfg.embassyUrl) return;
	try {
		await fetch(`${cfg.embassyUrl}/embassy/agy/turn-ended`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${cfg.token}`,
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
		});
	} catch {
		// Fail open: never stall AGY when Pi Roam is stopped or unreachable.
	}
}

async function main() {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	if (!raw) {
		process.stdout.write("{}\n");
		return;
	}

	const payload = JSON.parse(raw);
	const cfg = loadConfig();
	const event = payload.hookEventName;
	const cid = typeof payload.conversationId === "string" ? payload.conversationId : "";

	if (event === "SessionStart") {
		recordSession(cfg.embassyDir, payload, "active");
		process.stdout.write("{}\n");
		return;
	}

	if (event === "PreInvocation") {
		// Mark session active on every invocation (covers Turn 2+ and refreshes TTL across long multi-round turns).
		recordSession(cfg.embassyDir, payload, "active");
		// On invocation 0 take both steer and followUp; on subsequent rounds mid-turn, take steer messages immediately.
		const modes = payload.invocationNum === 0 ? null : ["steer"];
		const messages = claimInbox(cfg.embassyDir, cid, modes);
		if (messages.length > 0) {
			process.stdout.write(
				`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: formatInboxBlock(messages) } }] })}\n`,
			);
			return;
		}
		process.stdout.write("{}\n");
		return;
	}

	if (event === "Stop") {
		// Catch messages that arrived after the last PreInvocation before letting the turn finish.
		if (!payload.continuationActive) {
			const late = claimInbox(cfg.embassyDir, cid, null);
			if (late.length > 0) {
				process.stdout.write(`${JSON.stringify({ decision: "continue", reason: formatInboxBlock(late) })}\n`);
				return;
			}
		}
		if (payload.fullyIdle === false) {
			// Not the final answer: AGY starts another turn when a background task finishes. It starts none when the task is
			// cancelled, so leave a record that Pi Roam's supervisor can check against AGY's own state.
			recordSession(cfg.embassyDir, payload, "background");
		} else {
			recordSession(cfg.embassyDir, payload, "idle");
			if (cid && SAFE_ID.test(cid)) {
				const { stepIndex, content } = extractFinalResponse(payload.transcriptPath);
				await postTurnEnded(cfg, {
					conversationId: cid,
					stepIndex,
					terminationReason: payload.terminationReason || "NO_TOOL_CALL",
					finalResponse: content,
					...(payload.error ? { error: String(payload.error) } : {}),
					...(payload.cwd ? { cwd: String(payload.cwd) } : {}),
				});
			}
		}
		process.stdout.write("{}\n");
		return;
	}

	process.stdout.write("{}\n");
}

main().catch(() => {
	// Always fail open on unexpected hook errors.
	process.stdout.write("{}\n");
});
