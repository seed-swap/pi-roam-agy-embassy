// What a person may do in a Pi Roam session, asked at the moment it matters: access can change at any time.

import { type Ctx, callerKeyOf, type PersonId, type PiRoamPrincipal, type SessionId } from "@earendil-works/pi-roam/v1";
import { SessionAccess } from "@earendil-works/pi-roam/v1/server";

/** Checks whether `person` holds `tick` (`"read"` or `"send"`) on `session` right now. */
export async function hasSessionTick(
	session: SessionId,
	person: PersonId,
	tick: "read" | "send",
	ctx: Ctx<PiRoamPrincipal>,
): Promise<boolean> {
	const access = await ctx.get(SessionAccess, { session, callerKey: callerKeyOf({ kind: "person", person }) });
	try {
		const given = access.state.value.kind === "live" ? access.answer.value : null;
		return given?.ticks.includes(tick) === true;
	} finally {
		access.release();
	}
}
