// One-strike persistent circuit breaker for `agy acp`: trips immediately on the first 403/ToS refusal and never retries.

/** Transport selection mode: `auto` prefers ACP unless tripped; `tmux` forces interactive fallback. */
export type TransportOverride = "auto" | "acp" | "tmux";

/** Persisted circuit breaker state saved in `<embassyDir>/state.json`. */
export type CircuitState = {
	/** Permanently latched true on the very first ACP refusal until manually reset by the owner. */
	readonly acpDisabled: boolean;
	readonly trippedAt?: number;
	readonly reason?: string;
	readonly transportOverride: TransportOverride;
};

/** Default healthy circuit state: ACP primary, not tripped. */
export const DEFAULT_CIRCUIT: CircuitState = {
	acpDisabled: false,
	transportOverride: "auto",
};

/** Patterns indicating a Google Antigravity ToS, entitlement, or 403 refusal on ACP. */
const REFUSAL_PATTERNS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
	{ label: "HTTP 403", pattern: /\b403\b/i },
	{ label: "PERMISSION_DENIED", pattern: /\bPERMISSION_DENIED\b/i },
	{ label: "Terms of Service", pattern: /terms of service|\btos\b|policy violation/i },
	{ label: "Account disabled/suspended", pattern: /disabled in this account|account.*suspend|access.*suspend/i },
	{ label: "Not permitted / blocked", pattern: /not permitted|access denied|forbidden/i },
	{ label: "Auth refusal", pattern: /authentication required|unauthenticated/i },
];

/**
 * Inspects an error string or stderr chunk from `agy acp` and returns the refusal label if it looks like a policy,
 * permission, or 403 refusal that must immediately trip the one-strike circuit breaker; otherwise `null`.
 */
export function detectAcpRefusal(text: string): string | null {
	for (const { label, pattern } of REFUSAL_PATTERNS) {
		if (pattern.test(text)) return label;
	}
	return null;
}

/** Resolves which transport (`acp` or `tmux`) should handle new spawns and resumes under `circuit`. */
export function resolveActiveTransport(circuit: CircuitState): "acp" | "tmux" {
	// A tripped one-strike latch always overrides `transportOverride` until explicitly cleared.
	if (circuit.acpDisabled) return "tmux";
	return circuit.transportOverride === "tmux" ? "tmux" : "acp";
}
