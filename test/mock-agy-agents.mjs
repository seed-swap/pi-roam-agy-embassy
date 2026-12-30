#!/usr/bin/env node
// Deterministic mock `agy agents` subcommand for testing custom agent discovery without invoking the real CLI.

if (process.argv[2] !== "agents") {
	process.stderr.write(`mock-agy-agents: unexpected subcommand: ${process.argv.slice(2).join(" ")}\n`);
	process.exit(2);
}

const raw = process.env.MOCK_AGENTS_OUTPUT ?? "Available agents:\ncode-reviewer\n";
process.stdout.write(raw);
