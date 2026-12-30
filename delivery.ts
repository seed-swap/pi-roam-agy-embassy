// Delivers one outcome of an AGY conversation to the Pi Roam sessions that watch it, waking their workers.

import {
	BACKGROUND_CONTEXT,
	isChordError,
	type PersonId,
	type Reference,
	reportError,
	sleep,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { hasSessionTick } from "./access.ts";
import { type EmbassyStore, TURNS_MAX, WAKE_PREFIX, type WatchEntry } from "./contract.ts";
import { embassyPlugin } from "./plugin.ts";

export { WAKE_PREFIX };

/** Maximum time allowed for a cold Pi Roam worker to boot and accept one delivery. */
const DELIVERY_TIMEOUT_MS = 60_000;

/** Pauses before each further try of a failed delivery; the watcher may have no other way to learn the outcome. */
const RETRY_AFTER_MS = [2_000, 15_000];

/** The embassy speaking for itself, not for Gemini. */
export const EMBASSY_AUTHOR = {
	kind: "plugin",
	plugin: embassyPlugin.name,
	name: "Antigravity Embassy",
} as const satisfies InputAuthor;

/** What became of a run, with Gemini's own words apart: a session it may not write to must not get those. */
export type Outcome = {
	/** What happened, as the headline says it after "Gemini". */
	readonly headline: string;
	/** What the embassy itself has to say about it. */
	readonly facts?: string;
	/** What comes from Gemini or its work. */
	readonly words: string;
};

/** Embassy notice attached once on the delivery that reaches `TURNS_MAX`, explaining why later turns stay silent. */
const CAP_TRANSITION_NOTICE =
	`Notice: automated wake-ups for this conversation reached the anti-loop cap (${TURNS_MAX}/${TURNS_MAX} consecutive deliveries). ` +
	"Further ordinary answers won't auto-wake this session until a human mentions @Gemini in this session; read later replies with janbam__agyembassy__read.";

/** Writes `outcome` as the message a watching session wakes up to, with Gemini's words unless something `withheld` them. */
function formatOutcome(conversationId: string, outcome: Outcome, withheld: string | null, hitsCap: boolean): string {
	const words =
		withheld === null
			? outcome.words
			: `${withheld}, so its text isn't shown here. Read it with janbam__agyembassy__read.`;
	const facts = [...(outcome.facts === undefined ? [] : [outcome.facts]), ...(hitsCap ? [CAP_TRANSITION_NOTICE] : [])];
	return [`${WAKE_PREFIX}${outcome.headline} — conversation ${conversationId}]`, ...facts, words].join("\n\n");
}

/** Per-runtime, per-`(conversationId, roamSession)` delivery queues so cap checks, threshold notices, and turn increments stay linearizable. */
const PAIR_QUEUES = new WeakMap<ServerRuntime, Map<string, Promise<void>>>();

/** Serializes async delivery work for one `(conversationId, roamSession)` pair without poisoning later turns on error. */
function serializePairDelivery<T>(runtime: ServerRuntime, pair: string, task: () => Promise<T>): Promise<T> {
	let queues = PAIR_QUEUES.get(runtime);
	if (queues === undefined) {
		queues = new Map<string, Promise<void>>();
		PAIR_QUEUES.set(runtime, queues);
	}
	const prev = queues.get(pair) ?? Promise.resolve();
	const next = prev.then(task, task);
	const tail = next.then(
		() => {},
		() => {},
	);
	queues.set(pair, tail);
	void tail.finally(() => {
		if (queues.get(pair) === tail) queues.delete(pair);
	});
	return next;
}

/**
 * Wakes the session of each of `watches`, taken for this outcome, and marks them delivered. Deliveries for the same
 * `(conversationId, roamSession)` pair are serialized with a fresh turn counter so concurrent `every_turn` completions
 * never skip or duplicate the threshold notice, never deliver a ninth ordinary answer, and never leak a slot on
 * failure. Gemini's access is asked for each try: a session may turn Private at any time.
 */
export async function deliverToWatches(args: {
	runtime: ServerRuntime;
	store: Reference<typeof EmbassyStore>;
	conversationId: string;
	watches: readonly WatchEntry[];
	outcome: Outcome;
	/** Whom Gemini is signed in as; `null`, not known, counts as no access. */
	gemini: PersonId | null;
	/** Who speaks when Gemini's words are included; without them it is always the embassy. */
	author: InputAuthor;
	requestId: string;
	/** True for give-up notices that must bypass the ordinary anti-loop cap. */
	evenCapped?: boolean;
	/** Optional retry backoff override (defaults to `RETRY_AFTER_MS`; used by tests). */
	retryAfterMs?: readonly number[];
	onDelivered?: () => void;
	onSkippedCapped?: () => void;
}): Promise<void> {
	const { runtime, store, gemini, requestId } = args;
	const retries = args.retryAfterMs ?? RETRY_AFTER_MS;
	await Promise.all(
		args.watches.map((watch) => {
			const session = watch.roamSession;
			const pair = `${args.conversationId}::${session}`;
			return serializePairDelivery(runtime, pair, async () => {
				// Read the fresh counter under the pair lock so concurrent completions see prior increments coherently.
				const turns = await store.pairTurnsOf(
					{ agyConversationId: args.conversationId, roamSession: session },
					BACKGROUND_CONTEXT,
				);
				if (!args.evenCapped && turns >= TURNS_MAX) {
					if (watch.mode === "once") await store.dropWatch({ watchId: watch.id }, BACKGROUND_CONTEXT);
					args.onSkippedCapped?.();
					return;
				}
				// Announce the cap transition exactly once on the threshold delivery (turns: TURNS_MAX - 1 -> TURNS_MAX).
				const hitsCap = turns === TURNS_MAX - 1;
				for (let attempt = 0; ; attempt++) {
					const ctx = withAbortSignal(AbortSignal.timeout(DELIVERY_TIMEOUT_MS), BACKGROUND_CONTEXT);
					try {
						await runtime.host.root(async (root) => {
							const mayWrite = gemini !== null && (await hasSessionTick(session, gemini, "send", root));
							const withheld = mayWrite
								? null
								: gemini === null
									? "Pi Roam doesn't know yet who Gemini is signed in as"
									: "Gemini has no send access to this session";
							const control = await root.get(SessionControl, { session });
							await control.send(
								{
									...(watch.conversation === undefined ? {} : { conversation: watch.conversation }),
									text: formatOutcome(args.conversationId, args.outcome, withheld, hitsCap),
									author: mayWrite ? args.author : EMBASSY_AUTHOR,
									// The session takes a request id once, so a retry can't deliver twice.
									requestId,
									whenBusy: "followUp",
								},
								root,
							);
						}, ctx);
					} catch (error) {
						// Plugin unloading cuts off deliveries; don't sleep-retry, advance turns, or drop the watch while shutting down.
						if (isChordError(error, "released")) throw error;
						const pause = retries[attempt];
						if (pause !== undefined) {
							await sleep(pause, BACKGROUND_CONTEXT);
							continue;
						}
						// Give up without advancing pairTurns so a failed delivery never leaks a slot or falsely caps the pair.
						if (watch.mode === "once") await store.dropWatch({ watchId: watch.id }, BACKGROUND_CONTEXT);
						reportError(`agy-embassy: could not deliver to session ${session}`, error, BACKGROUND_CONTEXT);
						return;
					}
					await store.markDelivered(
						{ watchId: watch.id, agyConversationId: args.conversationId, roamSession: session },
						BACKGROUND_CONTEXT,
					);
					args.onDelivered?.();
					return;
				}
			});
		}),
	);
}
