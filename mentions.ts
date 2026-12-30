// Pure Markdown-aware `@Gemini` mention detection: ignores code blocks, inline code, blockquotes, and inline
// quotations, and enforces provenance rules (humans anywhere outside code/quotes; agents only at start of a line).

/** Who authored the committed message being checked for `@Gemini` mentions. */
export type MentionProvenance = "human" | "agent";

/** Matches `@Gemini` anywhere outside word characters or domain suffixes like `@gemini.com`. */
const HUMAN_MENTION = /(^|[^\p{L}\p{N}_])@gemini(?![\p{L}\p{N}_]|\.\p{L})/iu;

/** Matches `@Gemini` only at the start of a non-indented line (at most 3 leading spaces). */
const AGENT_LINE_START_MENTION = /^ {0,3}@gemini(?![\p{L}\p{N}_]|\.\p{L})/imu;

/** Matches a Markdown fenced code opener (` ``` ` or `~~~`, up to 3 leading spaces). */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/** Matches a Markdown blockquote line (up to 3 leading spaces before `>`). */
const BLOCKQUOTE_LINE = /^ {0,3}>/;

/** Matches a Markdown 4-space or tab indented code line. */
const INDENTED_CODE_LINE = /^(?: {4}|\t)/;

/** Matches a Unicode letter or digit used to distinguish apostrophes inside words from single quotes. */
const WORD_CHAR = /[\p{L}\p{N}]/u;

/** Matching closing delimiters for paired inline quotation marks. */
const PAIRED_QUOTES: Readonly<Record<string, string>> = {
	'"': '"',
	"'": "'",
	"“": "”",
	"„": "“",
	"«": "»",
	"‘": "’",
};

/**
 * Returns whether `text` contains a deliberate `@Gemini` mention for `provenance` outside code and quotations.
 * Humans may mention `@Gemini` anywhere in prose; agents (including the session agent's own reply) must place it at
 * the start of a line so embedded references in reports never wake or spawn AGY.
 */
export function hasGeminiMention(text: string, provenance: MentionProvenance): boolean {
	// Fast pre-check avoids scanning messages that don't contain `@gemini` at all.
	if (!/@gemini/i.test(text)) return false;
	const masked = maskCodeAndQuotations(text);
	return provenance === "human" ? HUMAN_MENTION.test(masked) : AGENT_LINE_START_MENTION.test(masked);
}

/**
 * Replaces fenced code blocks, indented code blocks, blockquotes, inline code spans, and balanced inline quotations
 * with `#` while preserving newlines and column offsets so line-start checks never shift falsely to column 0.
 */
export function maskCodeAndQuotations(text: string): string {
	const blockMasked = maskBlockRegions(text);
	// Scan each paragraph independently so an unclosed quote can never swallow later paragraphs.
	return blockMasked
		.split(/(\r?\n[ \t]*\r?\n)/)
		.map((chunk, index) => (index % 2 === 1 ? chunk : maskInlineRegions(chunk)))
		.join("");
}

/** Masks fenced code blocks, blockquote lines, and CommonMark indented code blocks line by line. */
function maskBlockRegions(text: string): string {
	const lines = text.split(/\r?\n/);
	let fenceChar: "`" | "~" | null = null;
	let fenceLen = 0;
	let prevBlankOrCode = true;

	const out = lines.map((line) => {
		if (fenceChar !== null) {
			const close = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
			if (close.test(line)) {
				fenceChar = null;
				fenceLen = 0;
			}
			prevBlankOrCode = true;
			return "#".repeat(line.length);
		}

		const open = FENCE_OPEN.exec(line);
		if (open?.[1]) {
			const marker = open[1];
			// CommonMark: backtick fence info strings cannot contain backticks (those are inline code spans).
			const rest = line.slice(open[0].length);
			if (marker[0] !== "`" || !rest.includes("`")) {
				fenceChar = marker[0] as "`" | "~";
				fenceLen = marker.length;
				prevBlankOrCode = true;
				return "#".repeat(line.length);
			}
		}

		if (BLOCKQUOTE_LINE.test(line)) {
			// Mask the whole blockquote line so unclosed quotes inside a quote cannot bleed into prose below.
			prevBlankOrCode = false;
			return "#".repeat(line.length);
		}

		if (line.trim() === "") {
			prevBlankOrCode = true;
			return line;
		}

		if (prevBlankOrCode && INDENTED_CODE_LINE.test(line)) {
			prevBlankOrCode = true;
			return "#".repeat(line.length);
		}

		prevBlankOrCode = false;
		return line;
	});

	return out.join("\n");
}

/** Masks inline backtick code spans and balanced quotation pairs left-to-right within one paragraph. */
function maskInlineRegions(paragraph: string): string {
	const chars = [...paragraph];
	let i = 0;
	while (i < chars.length) {
		const ch = chars[i]!;

		// Inline code spans take priority over quotes inside them (e.g. `` `"` `` never opens a quote).
		if (ch === "`") {
			let runEnd = i;
			while (runEnd < chars.length && chars[runEnd] === "`") runEnd++;
			const tickLen = runEnd - i;
			const closeStart = findClosingBackticks(chars, runEnd, tickLen);
			if (closeStart >= 0) {
				maskRange(chars, i, closeStart + tickLen);
				i = closeStart + tickLen;
				continue;
			}
			i = runEnd;
			continue;
		}

		const closing = PAIRED_QUOTES[ch];
		if (closing !== undefined && isOpeningQuote(chars, i, ch)) {
			const closeAt = findClosingQuote(chars, i + 1, ch, closing);
			if (closeAt >= 0) {
				maskRange(chars, i, closeAt + 1);
				i = closeAt + 1;
				continue;
			}
		}

		i++;
	}
	return chars.join("");
}

/** Finds the start index of an exact `tickLen`-backtick closing run at or after `from`, or `-1`. */
function findClosingBackticks(chars: readonly string[], from: number, tickLen: number): number {
	let j = from;
	while (j < chars.length) {
		if (chars[j] !== "`") {
			j++;
			continue;
		}
		let runEnd = j;
		while (runEnd < chars.length && chars[runEnd] === "`") runEnd++;
		if (runEnd - j === tickLen) return j;
		j = runEnd;
	}
	return -1;
}

/** Returns whether `ch` at `index` can open a quotation rather than being an escaped char or word-internal apostrophe. */
function isOpeningQuote(chars: readonly string[], index: number, ch: string): boolean {
	if (isEscaped(chars, index)) return false;
	if (ch === "'") {
		const prev = index > 0 ? chars[index - 1]! : "";
		if (prev !== "" && WORD_CHAR.test(prev)) return false;
	}
	return true;
}

/** Finds the matching closing quote index at or after `from`, ignoring escaped quotes and word-internal apostrophes. */
function findClosingQuote(chars: readonly string[], from: number, open: string, close: string): number {
	for (let j = from; j < chars.length; j++) {
		if (chars[j] !== close || isEscaped(chars, j)) continue;
		if (close === "'" || close === "’") {
			const next = j + 1 < chars.length ? chars[j + 1]! : "";
			// Ignore apostrophes inside contractions (e.g. 'don't mention @Gemini').
			if (next !== "" && WORD_CHAR.test(next)) continue;
		}
		if (open === close && j === from) return j;
		return j;
	}
	return -1;
}

/** Returns whether the character at `index` is preceded by an odd number of backslashes. */
function isEscaped(chars: readonly string[], index: number): boolean {
	let slashes = 0;
	for (let k = index - 1; k >= 0 && chars[k] === "\\"; k--) slashes++;
	return slashes % 2 === 1;
}

/** Replaces non-newline characters in `[start, end)` with `#` so offsets and line boundaries stay intact. */
function maskRange(chars: string[], start: number, end: number): void {
	for (let k = start; k < end; k++) {
		if (chars[k] !== "\n" && chars[k] !== "\r") chars[k] = "#";
	}
}
