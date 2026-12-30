// Turn-ended callback endpoint (`/embassy/agy/turn-ended`) that wakes subscribed Pi Roam sessions with Gemini's reply.

import {
	BACKGROUND_CONTEXT,
	type Ctx,
	checkValue,
	contribute,
	type FacetHost,
	forbidden,
	isChordError,
	type PiRoamPrincipal,
	type Reference,
	reportError,
	sleep,
} from "@earendil-works/pi-roam/v1";
import { Http, type HttpRequest, type HttpResponse, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { EmbassyStore, TurnEndedPayload } from "./contract.ts";
import { deliverToWatches } from "./delivery.ts";
import { embassyPlugin } from "./plugin.ts";

/** How long `/embassy/agy/turn-ended` waits for fast deliveries before returning `202` while cold workers finish booting. */
const INLINE_WAIT_MS = 1_500;

/** Registers `POST /embassy/agy/turn-ended` on Pi Roam's HTTP server under Bearer Person auth. */
export function serveEmbassyCallback(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, embassyPlugin.id("callback"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const store = self.get(EmbassyStore, {});
		self.contribute(Http, {
			routes: {
				"POST /embassy/agy/turn-ended": {
					handler: (request, ctx) => handleTurnEnded(request, ctx as Ctx<PiRoamPrincipal>, runtime.value, store),
				},
			},
		});
	});
}

/** Delivers an AGY turn completion to every subscribed Pi Roam session, waking sleeping workers automatically. */
async function handleTurnEnded(
	request: HttpRequest,
	ctx: Ctx<PiRoamPrincipal>,
	runtime: ServerRuntime,
	store: Reference<typeof EmbassyStore>,
): Promise<HttpResponse> {
	const principal = ctx.principal;
	if (principal?.kind !== "person") {
		throw forbidden("agy-embassy: a signed-in person is required for turn-ended callbacks");
	}

	const raw = await request.json();
	const error = checkValue(TurnEndedPayload, raw);
	if (error !== undefined) {
		return { kind: "error", status: 400, message: `agy-embassy: invalid turn-ended payload (${error})` };
	}
	const payload = raw as TurnEndedPayload;

	await store.recordGemini({ person: principal.person }, ctx);

	// This is the outcome the run owed. Taking the run and its watches in one step leaves the supervisor nothing to add;
	// forgetting the run only after the last delivery keeps a crash in between from losing the outcome.
	const { run, watches, capped } = await store.takeOutcome({ agyConversationId: payload.conversationId }, ctx);

	// A session without access gets the headline too, so nothing but the name of a reason may be in it.
	const reason = /^[A-Z_]+$/.test(payload.terminationReason) ? ` (${payload.terminationReason})` : "";

	// Detach worker wake-ups from the short-lived hook HTTP request so a cold worker boot is never cancelled mid-start.
	let delivered = 0;
	let skippedRuntimeCapped = 0;
	const work = deliverToWatches({
		runtime,
		store,
		conversationId: payload.conversationId,
		watches,
		outcome: {
			headline: `turn finished${reason}`,
			words: `${payload.error ? `Error: ${payload.error}\n\n` : ""}${payload.finalResponse.trim() || "(No final text response.)"}`,
		},
		gemini: principal.person,
		author: { kind: "person", person: principal.person, name: principal.name },
		requestId: `agy:turn:${payload.conversationId}:${payload.stepIndex}`,
		onDelivered: () => delivered++,
		onSkippedCapped: () => skippedRuntimeCapped++,
	})
		.then(async () => {
			if (run !== null) await store.closeRun({ runId: run.id }, BACKGROUND_CONTEXT);
		})
		.catch((error) => {
			// Unloading cuts deliveries off; the run is still on disk for the next start.
			if (!isChordError(error, "released")) {
				reportError("agy-embassy: turn-ended delivery failed", error, BACKGROUND_CONTEXT);
			}
		});

	// Wait briefly so already-awake sessions finish synchronously; return 202 if cold workers are still booting.
	const finished = await Promise.race([work.then(() => true), sleep(INLINE_WAIT_MS, ctx).then(() => false)]);
	const pending = finished ? 0 : Math.max(0, watches.length - delivered - skippedRuntimeCapped);

	return {
		kind: "json",
		status: pending > 0 ? 202 : 200,
		value: {
			conversationId: payload.conversationId,
			stepIndex: payload.stepIndex,
			delivered,
			pending,
			skippedCapped: capped + skippedRuntimeCapped,
		},
	};
}
