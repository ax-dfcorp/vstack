// The entry Pi loads. Pi maps the imports of a TypeScript extension to its own
// running modules, while the bundle (ESM JavaScript) is loaded by Node and would
// resolve them to this package's node_modules: a second Pi in the process.
import { convertToLlm, serializeConversation, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function (pi: ExtensionAPI): Promise<void> {
	const bridge: typeof import("../src/index.js") = await import("../bundle/index.js");
	// Node keeps a loaded bundle for the life of the process, so /reload in a Pi that
	// started on a bundle from before the hand-over gets that one, which needs none.
	bridge.setHostPi?.({ convertToLlm, serializeConversation });
	bridge.default(pi);
}
