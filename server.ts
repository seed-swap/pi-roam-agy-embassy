// The Antigravity Embassy server facet: store, Streamable HTTP MCP, turn-ended callback, and AGY transport manager.

// Needs our fork of Pi Roam: reading a session from the search index. Upstream has no such module, so this facet fails to build there.
import "@earendil-works/pi-roam/v1/janbam-fork";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { serveEmbassyCallback } from "./callback.ts";
import { EmbassyStore } from "./contract.ts";
import { serveEmbassyManager } from "./manager.ts";
import { serveEmbassyMcp } from "./mcp.ts";
import { serveEmbassyStore } from "./store.ts";

export default defineFacet((host, self) => {
	serveEmbassyStore(host);
	serveEmbassyMcp(host);
	serveEmbassyCallback(host);
	serveEmbassyManager(host);
	self.contribute(SessionRemoved, async (session, ctx) => {
		await (await ctx.get(EmbassyStore, {})).forgetSession({ session }, ctx);
	});
});
