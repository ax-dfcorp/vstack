// The bundle must not bring a second Pi into the process: nothing in it imports
// pi-coding-agent statically, the entry hands the running Pi's functions over,
// and a host that loads the bundle without the entry still gets the package's own.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

import { conversationDigestOf } from "../src/cached-summary.ts";
import { hostPi, setHostPi } from "../src/host-pi.ts";

const PI = "@earendil-works/pi-coding-agent";
const packageDir = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
const MESSAGES = [{ role: "user", content: "hello", timestamp: 1 }];

describe("built bundle", () => {
	it("loads pi-coding-agent on demand only", async () => {
		const { metafile } = await build({ absWorkingDir: packageDir, entryPoints: ["bundle/index.js"], bundle: true, packages: "external", platform: "node", format: "esm", metafile: true, write: false, logLevel: "silent" });
		const kinds = Object.values(metafile.inputs).flatMap((input) => input.imports).filter(({ path }) => path === PI || path.startsWith(`${PI}/`)).map(({ kind }) => kind);
		assert.deepEqual(kinds, ["dynamic-import"]);
	});
});

describe("hostPi", () => {
	afterEach(() => setHostPi(undefined));

	it("falls back to the package's own copy without a hand-over", async () => {
		const api = await hostPi();
		assert.equal(api.convertToLlm, convertToLlm);
		assert.equal(api.serializeConversation, serializeConversation);
		assert.match(await conversationDigestOf(MESSAGES), /^[0-9a-f]{64}$/);
	});

	it("uses what the running Pi handed over", async () => {
		const own = await conversationDigestOf(MESSAGES);
		const seen = [];
		setHostPi({ convertToLlm: (messages) => { seen.push(messages); return messages; }, serializeConversation: () => "from the running Pi" });
		assert.notEqual(await conversationDigestOf(MESSAGES), own);
		assert.deepEqual(seen, [MESSAGES]);
	});

	it("gives no digest when the running Pi has no serializer", async () => {
		setHostPi({});
		assert.equal(await conversationDigestOf(MESSAGES), undefined);
	});
});

describe("extension entry", () => {
	const entry = manifest.pi.extensions[0];

	/** Loads the entry against a stand-in bundle and returns what that bundle was given. */
	async function loadEntry(name, bundleSource) {
		const calls = (globalThis.__bridgeEntryCalls = []);
		const hooks = registerHooks({
			resolve: (specifier, context, next) => specifier.endsWith("/bundle/index.js")
				? { url: `data:text/javascript,${encodeURIComponent(`const calls = globalThis.__bridgeEntryCalls; ${bundleSource}`)}`, format: "module", shortCircuit: true }
				: next(specifier, context),
		});
		try {
			const { default: activate } = await import(`../${entry}?${name}`);
			await activate("pi");
		} finally {
			hooks.deregister();
			delete globalThis.__bridgeEntryCalls;
		}
		return calls;
	}
	const registers = "export default (pi) => { calls.push(['register', pi]); };";

	it("is TypeScript, which is what makes Pi map its imports, and ships with the package", () => {
		assert.match(entry, /\.ts$/);
		assert.ok(existsSync(join(packageDir, entry)));
		assert.ok(manifest.files.some((path) => join(entry).startsWith(path)), `${entry} is not covered by "files"`);
	});

	it("hands the running Pi's functions over before the bridge registers", async () => {
		const calls = await loadEntry("current", `export const setHostPi = (api) => { calls.push(['host', api]); }; ${registers}`);
		assert.deepEqual(calls, [["host", { convertToLlm, serializeConversation }], ["register", "pi"]]);
	});

	it("registers a bundle from before the hand-over, which /reload gets in a Pi started on it", async () => {
		assert.deepEqual(await loadEntry("older", registers), [["register", "pi"]]);
	});
});
