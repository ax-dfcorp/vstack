/**
 * Notes Claude writes for the user arrive as signed thinking blocks labelled
 * `narration` and reach Pi as text; reasoning stays thinking (src/narration.ts).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { __testSetBridgeIntegrityState, __testSetSdkQueryFactory, streamClaudeAgentSdk } from "../src/index.ts";
import { endToolUseTurn, finalizeCurrentStream, processAssistantMessage, processStreamEvent } from "../src/assistant-stream.ts";
import { CLAUDE_ACCOUNT_ROUTER_SYMBOL } from "../src/account-router.ts";
import { describeBoundaryMessage } from "../src/cached-summary.ts";
import { loadConfig, resolveExternalConfigValue } from "../src/config.ts";
import { convertPiMessages } from "../src/convert.ts";
import { showNarrationEnabled, thinkingBlockLabel } from "../src/narration.ts";
import { driveSummaryQuery } from "../src/one-shot-summary.ts";
import { ctx, resetStack } from "../src/query-state.ts";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const model = {
	id: "claude-opus-5-6", name: "Claude Opus 5.6", api: "claude-bridge", provider: "pi-claude", baseUrl: "claude-bridge",
	reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 64000,
};
const TOOLS = new Map([["mcp__custom-tools__bash", "bash"]]);

/** A signature laid out like the API's: 08 04, field 2 { field 1 { ..., 42 <label> }, body }. */
function varint(value) {
	const out = [];
	while (value >= 128) { out.push((value % 128) | 128); value = Math.floor(value / 128); }
	return [...out, value];
}
const bytesField = (number, bytes) => [number * 8 + 2, ...varint(bytes.length), ...bytes];
function signature(label, bodyBytes = 300) {
	const header = [0x08, 0x24, 0x18, 0x02, 0x38, 0x01, ...(label === undefined ? [] : bytesField(8, [...Buffer.from(label)]))];
	return Buffer.from([0x08, 0x04, ...bytesField(2, [...bytesField(1, header), ...bytesField(2, Array.from({ length: bodyBytes }, (_, i) => (i * 37) % 256))])]).toString("base64");
}
const NOTE = signature("narration");
const REASONING = signature("thinking");
const NOTE_TEXT = "날짜 칸을 먼저 고치겠습니다.\n\n";

const chunks = (text, size) => text.match(new RegExp(`[\\s\\S]{1,${size}}`, "g")) ?? [];
const start = (index, content_block) => ({ type: "content_block_start", index, content_block });
const delta = (index, value) => ({ type: "content_block_delta", index, delta: value });
const stop = (index) => ({ type: "content_block_stop", index });
const thinkingDeltas = (index, text, size = 5) => chunks(text, size).map((part) => delta(index, { type: "thinking_delta", thinking: part }));
const thinking = (index, text, sig, sigSize = 1_000_000) => [
	start(index, { type: "thinking", thinking: "", signature: "" }),
	...thinkingDeltas(index, text),
	...chunks(sig ?? "", sigSize).map((part) => delta(index, { type: "signature_delta", signature: part })),
	stop(index),
];
const text = (index, value) => [start(index, { type: "text", text: "" }), delta(index, { type: "text_delta", text: value }), stop(index)];
const tool = (index, id = "toolu_1") => [
	start(index, { type: "tool_use", id, name: "mcp__custom-tools__bash", input: {} }),
	delta(index, { type: "input_json_delta", partial_json: '{"command":"ls"}' }),
	stop(index),
];
const messageStart = (id = "msg_1") => ({ type: "message_start", message: { id, model: model.id, usage: { input_tokens: 1 } } });
const messageEnd = (reason) => [{ type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 9 } }, { type: "message_stop" }];
const sdk = (events) => events.map((event) => ({ type: "stream_event", event }));

function open(showNarration = true) {
	const c = ctx();
	c.resetTurnState(model);
	c.showNarration = showNarration;
	const events = [];
	c.currentPiStream = {
		push: ({ partial: _partial, ...event }) => events.push(structuredClone(event)),
		end: () => events.push({ type: "stream_end" }),
	};
	return { c, events, output: c.turnOutput };
}
const play = (events) => { for (const message of sdk(events)) processStreamEvent(message, TOOLS, model); };
const types = (events) => events.map((event) => event.type);
const note = (value = NOTE_TEXT, sig = NOTE) => ({ type: "text", text: value, narrationSignature: sig });
const reasoning = (value, sig = REASONING) => ({ type: "thinking", thinking: value, thinkingSignature: sig });

beforeEach(() => resetStack());

describe("thinkingBlockLabel", () => {
	it("reads the label whatever the body length", () => {
		for (const size of [0, 50, 300, 20_000, 300_000]) {
			assert.equal(thinkingBlockLabel(signature("narration", size)), "narration");
			assert.equal(thinkingBlockLabel(signature("thinking", size)), "thinking");
		}
	});
	it("reads nothing from a missing, garbage, unlabelled or cut signature", () => {
		for (const value of [undefined, null, 7, "", "sig123", "!!!!", "narration", Buffer.from("narration").toString("base64"), "A".repeat(4000), signature(undefined)]) {
			assert.notEqual(thinkingBlockLabel(value), "narration", String(value).slice(0, 20));
		}
		for (let cut = 0; cut < NOTE.length; cut++) assert.doesNotThrow(() => thinkingBlockLabel(NOTE.slice(0, cut)));
	});
	it("ignores the word outside the label field", () => {
		const body = [...Buffer.from("narration")];
		const sig = Buffer.from(bytesField(2, [...bytesField(1, [0x08, 0x24, ...bytesField(8, [...Buffer.from("thinking")])]), ...bytesField(2, body), ...bytesField(8, body)])).toString("base64");
		assert.equal(thinkingBlockLabel(sig), "thinking");
	});
});

describe("streamed notes", () => {
	it("pushes a note once, as text, only when the block ends", () => {
		const { c, events } = open();
		const parts = thinking(0, NOTE_TEXT, NOTE);
		play([messageStart(), ...parts.slice(0, -1)]);
		assert.deepEqual(types(events), ["start"], "nothing of an open thinking block is shown");
		play([parts.at(-1)]);
		assert.deepEqual(events.slice(1), [
			{ type: "text_start", contentIndex: 0 },
			{ type: "text_delta", contentIndex: 0, delta: NOTE_TEXT },
			{ type: "text_end", contentIndex: 0, content: NOTE_TEXT },
		]);
		assert.deepEqual(c.turnOutput.content, [note()]);
	});
	it("accepts a signature split over several deltas", () => {
		const { c } = open();
		play([messageStart(), ...thinking(0, NOTE_TEXT, NOTE, 7)]);
		assert.deepEqual(c.turnOutput.content, [note()]);
	});
	it("keeps reasoning as thinking: label thinking (Korean text), other label, garbage, none", () => {
		for (const sig of [REASONING, signature("summary"), signature("narrations"), signature("Narration"), "garbage-signature", ""]) {
			const { c, events } = open();
			play([messageStart(), ...thinking(0, NOTE_TEXT, sig)]);
			assert.deepEqual(events.slice(1), [
				{ type: "thinking_start", contentIndex: 0 },
				{ type: "thinking_delta", contentIndex: 0, delta: NOTE_TEXT },
				{ type: "thinking_end", contentIndex: 0, content: NOTE_TEXT },
			], sig);
			assert.deepEqual(c.turnOutput.content, [reasoning(NOTE_TEXT, sig)]);
		}
	});
	it("keeps an empty or blank note as the block it was", () => {
		for (const value of ["", "\n\n"]) {
			const { c, events } = open();
			play([messageStart(), ...thinking(0, value, NOTE)]);
			assert.deepEqual(c.turnOutput.content, [reasoning(value, NOTE)]);
			assert.ok(!types(events).includes("text_start"));
		}
	});
	it("keeps order and indexes: reasoning, note, note, text, tool call", () => {
		const { events, output, c } = open();
		play([messageStart(), ...thinking(0, "생각", REASONING), ...thinking(1, "one\n\n", NOTE), ...thinking(2, "two\n\n", NOTE), ...text(3, "three"), ...tool(4), ...messageEnd("tool_use")]);
		assert.deepEqual(output.content.slice(0, 4), [reasoning("생각"), note("one\n\n"), note("two\n\n"), { type: "text", text: "three" }]);
		assert.equal(output.content[4].type, "toolCall");
		assert.deepEqual(events.filter((e) => e.type.endsWith("_start")).map((e) => [e.type, e.contentIndex]), [
			["thinking_start", 0], ["text_start", 1], ["text_start", 2], ["text_start", 3], ["toolcall_start", 4],
		]);
		assert.equal(output.stopReason, "toolUse");
		assert.equal(c.turnSawToolCall, true);
	});
	it("does not render the finished assistant copy again", () => {
		const { events, output } = open();
		play([messageStart(), ...thinking(0, NOTE_TEXT, NOTE), ...tool(1)]);
		const before = events.length;
		processAssistantMessage({ type: "assistant", message: { id: "msg_1", model: model.id, content: [{ type: "thinking", thinking: NOTE_TEXT, signature: NOTE }, { type: "tool_use", id: "toolu_1", name: "mcp__custom-tools__bash", input: { command: "ls" } }] } }, model, TOOLS);
		assert.equal(events.length, before);
		play(messageEnd("tool_use"));
		assert.deepEqual(output.content.map((b) => b.type), ["text", "toolCall"]);
	});
	it("a turn that ends on a note is a normal stop, not a tool boundary", () => {
		const { c, events, output } = open();
		play([messageStart(), ...thinking(0, NOTE_TEXT, NOTE), ...messageEnd("end_turn")]);
		assert.equal(c.turnSawToolCall, false);
		assert.ok(c.currentPiStream, "left to the query's own end");
		finalizeCurrentStream("stop", c);
		assert.deepEqual(types(events).slice(-2), ["done", "stream_end"]);
		assert.deepEqual(output.content, [note()]);
	});
});

describe("a thinking block that never closed", () => {
	it("is shown before a normal or forced end, by its label", () => {
		for (const end of [(c) => endToolUseTurn(c), (c) => finalizeCurrentStream("stop", c)]) {
			for (const [sig, type] of [[NOTE, "text"], [REASONING, "thinking"], ["", "thinking"]]) {
				const { c, events, output } = open();
				play([messageStart(), ...tool(0), ...thinking(1, NOTE_TEXT, sig).slice(0, -1)]);
				end(c);
				const shown = types(events).slice(types(events).indexOf("toolcall_end") + 1);
				assert.deepEqual(shown, [`${type}_start`, `${type}_delta`, `${type}_end`, "done", "stream_end"]);
				assert.equal(output.content[1].type, type);
				assert.ok(!("index" in output.content[1]));
			}
		}
	});
});

describe("completed message without stream events", () => {
	const copy = (content, id) => ({ type: "assistant", message: { ...(id ? { id } : {}), model: model.id, content } });
	it("renders like the stream, and a re-yield renders nothing more", () => {
		const { c, events } = open();
		const content = [{ type: "thinking", thinking: "생각", signature: REASONING }, { type: "thinking", thinking: NOTE_TEXT, signature: NOTE }, { type: "text", text: "끝" }];
		processAssistantMessage(copy(content, "m"), model, TOOLS);
		const once = events.length;
		processAssistantMessage(copy(content, "m"), model, TOOLS);
		processAssistantMessage(copy(content), model, TOOLS);
		assert.equal(events.length, once);
		assert.deepEqual(c.turnOutput.content, [reasoning("생각"), note(), { type: "text", text: "끝" }]);
		assert.deepEqual(types(events), ["start", "thinking_start", "thinking_delta", "thinking_end", "text_start", "text_delta", "text_end", "text_start", "text_delta", "text_end"]);
	});
});

describe("switched off", () => {
	it("streams a note as thinking, delta by delta", () => {
		const { c, events } = open(false);
		play([messageStart(), ...thinking(0, NOTE_TEXT, NOTE)]);
		assert.deepEqual(events.slice(1), [
			{ type: "thinking_start", contentIndex: 0 },
			...chunks(NOTE_TEXT, 5).map((part) => ({ type: "thinking_delta", contentIndex: 0, delta: part })),
			{ type: "thinking_end", contentIndex: 0, content: NOTE_TEXT },
		]);
		assert.deepEqual(c.turnOutput.content, [reasoning(NOTE_TEXT, NOTE)]);
	});
	it("adds nothing at a forced end and leaves the fallback unchanged", () => {
		const { c, events } = open(false);
		play([messageStart(), ...tool(0), ...thinking(1, "half", NOTE).slice(0, -1)]);
		endToolUseTurn(c);
		assert.deepEqual(types(events).slice(-3), ["thinking_delta", "done", "stream_end"]);
		const fallback = open(false);
		processAssistantMessage({ type: "assistant", message: { id: "m", content: [{ type: "thinking", thinking: NOTE_TEXT, signature: NOTE }] } }, model, TOOLS);
		assert.deepEqual(types(fallback.events), ["start", "thinking_start", "thinking_delta", "thinking_end"]);
		assert.deepEqual(fallback.c.turnOutput.content, [reasoning(NOTE_TEXT, NOTE)]);
	});
	it("env wins over the setting; on by default", () => {
		assert.equal(showNarrationEnabled(undefined, {}), true);
		assert.equal(showNarrationEnabled(false, {}), false);
		assert.equal(showNarrationEnabled(false, { CLAUDE_BRIDGE_SHOW_NARRATION: "1" }), true);
		assert.equal(showNarrationEnabled(true, { CLAUDE_BRIDGE_SHOW_NARRATION: "0" }), false);
	});
	it("is read from both config channels", () => {
		const root = mkdtempSync(join(tmpdir(), "claude-bridge-narration-"));
		const old = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = root;
			mkdirSync(join(root, "project"));
			writeFileSync(join(root, "claude-bridge.json"), JSON.stringify({ provider: { showNarration: false } }));
			assert.equal(loadConfig(join(root, "project")).provider.showNarration, false);
			assert.equal(resolveExternalConfigValue("showNarration", join(root, "project")).value, false);
			writeFileSync(join(root, "settings.json"), JSON.stringify({ vstack: { extensionManager: { config: { "@vanillagreen/pi-claude-bridge": { showNarration: true } } } } }));
			assert.equal(loadConfig(join(root, "project")).provider.showNarration, true);
		} finally {
			if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = old;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("replaying history", () => {
	const user = { role: "user", content: "hi", timestamp: 1 };
	const assistant = (content, extra = {}) => ({ role: "assistant", content, api: model.api, provider: "pi-claude", model: model.id, stopReason: "stop", timestamp: 2, usage: {}, ...extra });
	const rebuilt = (message) => convertPiMessages([user, message]).anthropicMessages[1].content;

	it("gives Claude the original blocks back, switched on or off", () => {
		const turn = [messageStart(), ...thinking(0, "생각 ", REASONING), ...thinking(1, ` ${NOTE_TEXT}`, NOTE), ...text(2, "ok"), ...tool(3), ...messageEnd("tool_use")];
		const sides = [true, false].map((show) => {
			resetStack();
			const { output } = open(show);
			play(turn);
			return rebuilt(JSON.parse(JSON.stringify(output)));
		});
		assert.deepEqual(sides[0], sides[1]);
		assert.deepEqual(sides[0].slice(0, 3), [
			{ type: "thinking", thinking: "생각 ", signature: REASONING },
			{ type: "thinking", thinking: ` ${NOTE_TEXT}`, signature: NOTE },
			{ type: "text", text: "ok" },
		]);
	});
	it("leaves a session recorded before the change as it was", () => {
		assert.deepEqual(rebuilt(assistant([reasoning(NOTE_TEXT, NOTE), { type: "text", text: "ok" }])), [
			{ type: "thinking", thinking: NOTE_TEXT, signature: NOTE },
			{ type: "text", text: "ok" },
		]);
	});
	it("never sends a signature recorded under another provider", () => {
		const blocks = rebuilt(assistant([note()], { provider: "openai", api: "openai-responses", model: "gpt" }));
		assert.deepEqual(blocks.at(-1), { type: "text", text: NOTE_TEXT });
		assert.ok(blocks.every((block) => block.type === "text" && !("signature" in block)));
	});
	it("reaches a GPT model as plain text", async () => {
		const { transformMessages } = await import(new URL("../node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js", import.meta.url));
		const [, message] = transformMessages([user, assistant([reasoning("secret"), note()])], { ...model, id: "gpt-5.6-sol", provider: "openai-codex", api: "openai-codex-responses" });
		assert.deepEqual(message.content, [{ type: "text", text: NOTE_TEXT }]);
	});
	it("does not name a compaction boundary by a note", () => {
		const call = { type: "toolCall", id: "t", name: "bash", arguments: {} };
		assert.equal(describeBoundaryMessage(assistant([note(), call])), "your call to `bash`");
		assert.equal(describeBoundaryMessage(assistant([note(), { type: "text", text: "Done." }])), 'your reply that begins "Done."');
	});
});

describe("whole queries", () => {
	const context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
	const routerFor = (labels) => ({
		version: 1,
		acquire: ({ excludedProfileIds = [] }) => {
			const label = labels.find((entry) => !excludedProfileIds.includes(entry));
			if (!label) throw new Error("no account");
			return { profileId: label, label, configDir: `/profiles/${label}` };
		},
		recordIdentity() {}, recordUsage() {}, recordRateLimit: () => Date.now() + 60_000, recordFailure() {}, recordSuccess() {}, current: () => undefined,
	});
	function fakeQuery(messages, hang) {
		let release;
		const closed = new Promise((resolve) => { release = resolve; });
		return {
			async *[Symbol.asyncIterator]() {
				for (const message of messages) {
					if (message instanceof Error) throw message;
					yield message;
				}
				if (hang) { hang(); await closed; throw new Error("aborted"); }
			},
			close: () => release(), async interrupt() { release(); }, async accountInfo() { return {}; },
			async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() { return {}; },
		};
	}
	async function run(factory, options = {}) {
		__testSetSdkQueryFactory(factory);
		const events = [];
		for await (const event of streamClaudeAgentSdk(model, context, { sessionId: "pi-session", ...options })) events.push(event);
		return events;
	}
	const init = { type: "system", subtype: "init", session_id: "s" };
	const savedEnv = {};
	beforeEach(() => {
		for (const key of ["CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT", "CLAUDE_BRIDGE_SHOW_NARRATION"]) savedEnv[key] = process.env[key];
		process.env.CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT = "0";
		process.env.CLAUDE_BRIDGE_SHOW_NARRATION = "1";
		globalThis[CLAUDE_ACCOUNT_ROUTER_SYMBOL] = routerFor(["a", "b"]);
		__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
	});
	afterEach(() => {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		delete globalThis[CLAUDE_ACCOUNT_ROUTER_SYMBOL];
		__testSetSdkQueryFactory();
		__testSetBridgeIntegrityState({ sharedSession: null, ui: null });
	});

	it("the env switch reaches the query", async () => {
		const turn = [init, ...sdk([messageStart(), ...thinking(0, NOTE_TEXT, NOTE), ...text(1, "끝"), ...messageEnd("end_turn")]), { type: "result", subtype: "success", result: "끝" }];
		const on = await run(() => fakeQuery(turn));
		assert.deepEqual(on.at(-1).message.content, [note(), { type: "text", text: "끝" }]);
		process.env.CLAUDE_BRIDGE_SHOW_NARRATION = "0";
		const off = await run(() => fakeQuery(turn));
		assert.deepEqual(off.at(-1).message.content, [reasoning(NOTE_TEXT, NOTE), { type: "text", text: "끝" }]);
	});
	it("a failure inside a held block moves to the next account and leaks nothing", async () => {
		let calls = 0;
		const events = await run(() => ++calls === 1
			? fakeQuery([init, ...sdk([messageStart(), ...thinking(0, "lost", NOTE).slice(0, -1)]), new Error("socket timeout")])
			: fakeQuery([init, ...sdk([messageStart(), ...text(0, "from b"), ...messageEnd("end_turn")]), { type: "result", subtype: "success", result: "from b" }]));
		assert.equal(calls, 2);
		assert.deepEqual(events.at(-1).message.content, [{ type: "text", text: "from b" }]);
		assert.ok(!types(events).some((type) => type.startsWith("thinking")));
	});
	it("a shown note is committed output: no replay", async () => {
		let calls = 0;
		const events = await run(() => { calls++; return fakeQuery([init, ...sdk([messageStart(), ...thinking(0, NOTE_TEXT, NOTE)]), new Error("socket timeout")]); });
		assert.equal(calls, 1);
		assert.equal(events.at(-1).type, "error");
		assert.deepEqual(events.at(-1).error.content, [note()]);
	});
	it("an abort inside a held block shows what was received, as thinking", async () => {
		const abort = new AbortController();
		const events = await run(() => fakeQuery([init, ...sdk([messageStart(), ...thinking(0, "half a th", "").slice(0, -1)])], () => abort.abort()), { signal: abort.signal });
		assert.deepEqual(types(events), ["start", "thinking_start", "thinking_delta", "thinking_end", "error"]);
		assert.equal(events.at(-1).reason, "aborted");
		assert.deepEqual(events.at(-1).error.content, [reasoning("half a th", "")]);
	});
	it("a summary never takes a note for its text", async () => {
		const messages = [init, ...sdk([messageStart(), ...thinking(0, NOTE_TEXT, NOTE), ...messageEnd("end_turn")]), { type: "result", subtype: "success", result: "" }];
		const events = [];
		const stream = driveSummaryQuery(model, undefined, { createStream: createAssistantMessageEventStream, queryFactory: () => fakeQuery(messages), queryOptions: {}, blocks: [{ type: "text", text: "summarize" }], label: "cached summary", rejectToolUse: true });
		for await (const event of stream) events.push(event);
		assert.equal(events.at(-1).type, "error");
		assert.match(events.at(-1).error.errorMessage, /no text/);
	});
});
