#!/usr/bin/env node
// One-shot local enrollment helper for the Pi Roam ↔ AGY Twin-Embassy.
// Redeems a Pi Roam invite link as `Gemini`, writes `0600` `~/.gemini/config/agy-embassy.json`,
// registers the `pi-roam` Streamable HTTP MCP server in AGY, and merges `agy-embassy` hooks into
// `~/.gemini/config/hooks.json` without ever printing the invite token or issued sign-in token.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";

const DEFAULT_URL = "http://127.0.0.1:8799";
const DEFAULT_NAME = "Gemini";

/** Extracts the raw invite token from a Pi Roam invite URL (fragment or path) or raw token string. */
function extractInviteToken(input) {
	const trimmed = input.trim();
	if (!trimmed) return "";
	if (trimmed.includes("://")) {
		const url = new URL(trimmed);
		if (url.hash.length > 1) return decodeURIComponent(url.hash.slice(1));
		const match = url.pathname.match(/\/(?:_pi-roam|_p4)\/invite\/([^/]+)$/);
		if (match?.[1]) return decodeURIComponent(match[1]);
	}
	return trimmed;
}

/** Atomically writes UTF-8 text to `filePath` with mode `0600` so secrets are never world-readable. */
function writeAtomic(filePath, content, mode = 0o600) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
	fs.writeFileSync(tmp, content, { mode });
	fs.renameSync(tmp, filePath);
}

/** Reads the invite link from CLI argv (skipping flags) or stdin (interactive prompt if attached to a TTY). */
async function readInviteInput() {
	const positional = process.argv.slice(2).find((arg) => !arg.startsWith("-"));
	if (positional?.trim()) return positional.trim();
	if (process.stdin.isTTY) {
		const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
		try {
			return (await rl.question("Paste Pi Roam invite link for Gemini: ")).trim();
		} finally {
			rl.close();
		}
	}
	return fs.readFileSync(0, "utf8").trim();
}

/** Checks whether an existing Bearer token is still accepted by `/embassy/mcp`. */
async function isTokenAlive(embassyUrl, token) {
	if (!token) return false;
	try {
		const res = await fetch(`${embassyUrl}/embassy/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
		});
		return res.ok;
	} catch {
		return false;
	}
}

/** Redeems `inviteToken` at Pi Roam's invite endpoint as either a signed-in person (`existingToken`) or newcomer. */
async function redeemInvite(embassyUrl, inviteToken, personName, existingToken = "") {
	const headers = {
		"content-type": "application/json",
		"user-agent": "agy-embassy/0.1.0",
	};
	if (existingToken) headers.authorization = `Bearer ${existingToken}`;
	const bodyPayload = existingToken ? { token: inviteToken } : { token: inviteToken, name: personName };
	const response = await fetch(`${embassyUrl}/_pi-roam/invite/`, {
		method: "POST",
		headers,
		body: JSON.stringify(bodyPayload),
	});
	const body = await response.json().catch(() => null);
	if (!response.ok || !body || typeof body.open !== "string") {
		const reason = body && typeof body.refused === "string" ? body.refused : `HTTP ${response.status}`;
		throw new Error(`Invite redemption failed (${reason}). Generate a fresh invite link and retry.`);
	}
	if (!existingToken && (typeof body.token !== "string" || body.token.length === 0)) {
		throw new Error("Invite redemption did not issue a sign-in token.");
	}
	return { token: typeof body.token === "string" ? body.token : existingToken, open: body.open };
}

/** Merges the `agy-embassy` lifecycle hooks into `~/.gemini/config/hooks.json` without touching other hooks. */
function installHooks(hooksPath, hookScript) {
	let existing = {};
	if (fs.existsSync(hooksPath)) {
		existing = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
	}
	const handler = { type: "command", command: `node ${hookScript}`, timeout: 10 };
	existing["agy-embassy"] = {
		SessionStart: [handler],
		PreInvocation: [handler],
		Stop: [handler],
	};
	writeAtomic(hooksPath, `${JSON.stringify(existing, null, 2)}\n`, 0o600);
}

/** Verifies the live `/embassy/mcp` endpoint responds to `initialize` and `tools/list` with the new token. */
async function verifyMcp(embassyUrl, token) {
	const call = async (id, method, params = {}) => {
		const res = await fetch(`${embassyUrl}/embassy/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
		});
		if (!res.ok) throw new Error(`MCP ${method} failed with HTTP ${res.status}`);
		const payload = await res.json();
		if (payload.error) throw new Error(`MCP ${method} error: ${payload.error.message ?? "unknown"}`);
		return payload.result;
	};
	await call(1, "initialize", {
		protocolVersion: "2025-03-26",
		capabilities: {},
		clientInfo: { name: "agy-embassy-enroll", version: "0.1.0" },
	});
	const listed = await call(2, "tools/list");
	return Array.isArray(listed?.tools) ? listed.tools.map((t) => t.name) : [];
}

async function main() {
	const embassyUrl = (process.env.PI_ROAM_EMBASSY_URL?.trim() || DEFAULT_URL).replace(/\/+$/, "");
	const personName = process.env.PI_ROAM_EMBASSY_NAME?.trim() || DEFAULT_NAME;
	const home = os.homedir();
	const geminiConfigDir = path.join(home, ".gemini", "config");
	const configPath = path.join(geminiConfigDir, "agy-embassy.json");
	const hooksPath = path.join(geminiConfigDir, "hooks.json");
	const embassyDir =
		process.env.PI_ROAM_EMBASSY_DIR?.trim() ||
		path.join(home, ".local", "share", "pi", "pis", "default", "server", "agy-embassy");
	const hookScript = path.resolve(
		path.dirname(new URL(import.meta.url).pathname),
		"..",
		"hooks",
		"agy-embassy-hook.mjs",
	);

	const rawInput = await readInviteInput();
	const inviteToken = extractInviteToken(rawInput);
	if (!inviteToken) {
		throw new Error("No invite link or token provided.");
	}

	const forceFresh = process.argv.includes("--fresh");
	let existingToken = "";
	if (!forceFresh && fs.existsSync(configPath)) {
		try {
			const existingCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
			if (typeof existingCfg.token === "string" && (await isTokenAlive(embassyUrl, existingCfg.token))) {
				existingToken = existingCfg.token;
			}
		} catch {
			existingToken = "";
		}
	}

	const { token, open } = await redeemInvite(embassyUrl, inviteToken, personName, existingToken);
	if (!existingToken) {
		writeAtomic(configPath, `${JSON.stringify({ embassyUrl, token, embassyDir }, null, 2)}\n`, 0o600);
		execFileSync(
			"agy",
			["mcp", "add", "--header", `Authorization: Bearer ${token}`, "pi-roam", `${embassyUrl}/embassy/mcp`],
			{
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		installHooks(hooksPath, hookScript);
	}
	const tools = await verifyMcp(embassyUrl, token);

	if (existingToken) {
		console.log(
			`Joined existing "${personName}" Person to new place (open: ${open}); kept existing credentials (pass --fresh to create a new Person).`,
		);
	} else {
		console.log(`Enrolled "${personName}" in Pi Roam (open: ${open})`);
		console.log(`Wrote 0600 config: ${configPath}`);
		console.log(`Registered AGY MCP: pi-roam -> ${embassyUrl}/embassy/mcp`);
		console.log(`Updated AGY hooks: ${hooksPath} (agy-embassy added; existing hooks preserved)`);
	}
	console.log(`Live MCP check: OK (${tools.join(", ")})`);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
});
