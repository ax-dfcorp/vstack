// The running Pi's own functions, handed over by extensions/index.ts.
//
// Node resolves the bundle's imports from this package, so a static import of
// @earendil-works/pi-coding-agent anywhere in src/ loads the package's own copy:
// a second full Pi in every process (about 65 MB and 0.17 s), possibly of another
// version than the Pi that writes the summary request. Import its types only, and
// take its functions from here. tests/unit-host-pi.mjs checks the built bundle.

import { debug } from "./debug.js";

/** Optional: an older Pi may not export them. */
export type HostPi = Partial<Pick<typeof import("@earendil-works/pi-coding-agent"), "convertToLlm" | "serializeConversation">>;

let handedOver: HostPi | undefined;
let ownCopy: Promise<HostPi> | undefined;

export function setHostPi(api: HostPi | undefined): void {
	handedOver = api;
}

/** The running Pi's functions, or the package's own copy (loaded on first use) for a host that loads the bundle without the entry. */
export async function hostPi(): Promise<HostPi> {
	return handedOver ?? (ownCopy ??= import("@earendil-works/pi-coding-agent").catch((error): HostPi => {
		debug("hostPi: no hand-over and no own copy of pi-coding-agent:", error);
		return {};
	}));
}
