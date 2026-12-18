/**
 * A new session starts on a young sibling's recorded system prompt (same
 * account folder, cwd, model and tools) and receives the difference to the
 * current append as a <system_prompt_update> diff in its first prompt, so the
 * sibling's cached system prompt is read instead of written (snapshot-reuse.ts).
 * Measured 2026-12-18: 350 of 1,818 first requests in two weeks wrote their
 * whole ~110k-token prefix only because the project-memory index had changed.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";

import { appendVersion, loadAppendVersion, parseAppendUpdateBlock } from "../src/append-update.ts";
import { __testResetAppendDeliveries, deliveredAppendBaseline, pendingAppendUpdate, readSessionRecords } from "../src/session-persistence.ts";
import { findSnapshotReuse, readSiblingHead, siblingRefusal, snapshotReuseEnabled, toolSetKey } from "../src/snapshot-reuse.ts";

const root = mkdtempSync(join(tmpdir(), "claude-snapshot-reuse-"));
const projectDir = join(root, "projects", "-x-project");
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
after(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
	rmSync(projectDir, { recursive: true, force: true });
	mkdirSync(projectDir, { recursive: true });
	__testResetAppendDeliveries();
});

const NOW = Date.now();
const MODEL = "claude-opus-5-5";
const TOOLS = ["bash", "read", "edit", "mcp__paseo"];
const index = (n) => Array.from({ length: n }, (_, i) => `- [Note ${i}](note-${i}.md) — hook ${i} stays the same`).join("\n");
const append = (memoryLines, extra = "") => [
	"# CLAUDE.md",
	"",
	'<project_instructions path="/x/AGENTS.md">',
	"Rule one.\nRule two." + extra,
	"</project_instructions>",
	"",
	"# Project memory",
	"",
	"## MEMORY.md",
	memoryLines,
	"",
	"The following skills provide specialized instructions for specific tasks.",
	"<available_skills>",
	"  <skill><name>deck</name></skill>",
	"</available_skills>",
	"",
	"<pi_tool_guidance>",
	"Tools:\n- bash: run",
	"</pi_tool_guidance>",
].join("\n");
const BASE = append(index(400));
const CURRENT = append(index(400).replace("hook 40 stays the same", "hook 40 changed today"));

/** A transcript the way the CLI writes a new session: prompt, attachments, snapshot, request shape, response. */
function sibling(sessionId, { appendText = BASE, model = MODEL, tools = TOOLS, at = NOW - 5 * 60_000, prompt = "first prompt" } = {}) {
	const records = [
		{ type: "user", uuid: "u1", message: { role: "user", content: [{ type: "text", text: prompt }] } },
		{ type: "attachment", uuid: "a1", parentUuid: "u1", attachment: { type: "model", identity: { modelId: model } } },
		{ type: "attachment", uuid: "a2", parentUuid: "a1", attachment: { type: "prompt_snapshot", systemPrompt: ["core prompt", "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__", appendText] } },
		{ type: "api-request-shape", timestamp: new Date(at).toISOString(), shape: { system: [], tools: [...tools, "DeferredToolPlaceholder"].map((name) => ({ name })) } },
		{ type: "assistant", uuid: "r1", parentUuid: "a2", message: { role: "assistant", model, content: [{ type: "text", text: "ok" }] } },
		// Claude Code 2.1.351 records the same snapshot again after the launch's first response.
		{ type: "attachment", uuid: "a3", parentUuid: "r1", attachment: { type: "prompt_snapshot", systemPrompt: ["core prompt", "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__", appendText] } },
	];
	const path = join(projectDir, `${sessionId}.jsonl`);
	writeFileSync(path, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
	return path;
}

const find = (overrides = {}) => findSnapshotReuse({ projectDir, current: CURRENT, modelId: MODEL, toolNames: TOOLS, now: NOW, ...overrides });

describe("findSnapshotReuse", () => {
	it("starts on a young sibling's recorded append and carries the difference as a part diff", () => {
		sibling("sib-1");
		const reuse = find();
		assert.ok(reuse);
		assert.equal(reuse.base, BASE);
		assert.equal(reuse.sourceSessionId, "sib-1");
		assert.equal(reuse.update.mode, "diff");
		assert.equal(reuse.update.version, appendVersion(CURRENT));
		assert.match(reuse.update.block, /<part name='project_memory' change="modified">/);
		assert.match(reuse.update.block, /\+- \[Note 40\]\(note-40\.md\) — hook 40 changed today/);
		assert.ok(reuse.update.block.length < CURRENT.length * 0.15);
		// The text behind the diff is stored so later turns resolve its version.
		assert.equal(loadAppendVersion(reuse.update.version), CURRENT);
	});

	it("launches as before when a sibling already recorded the current append", () => {
		sibling("sib-old", { at: NOW - 20 * 60_000 });
		sibling("sib-same", { appendText: CURRENT, at: NOW - 30 * 60_000 });
		assert.equal(find(), undefined);
	});

	it("prefers the sibling whose first request is newest", () => {
		sibling("sib-older", { at: NOW - 40 * 60_000 });
		const mid = append(index(400).replace("hook 3 stays", "hook 3 moved"));
		sibling("sib-newer", { appendText: mid, at: NOW - 2 * 60_000 });
		assert.equal(find().sourceSessionId, "sib-newer");
	});

	it("refuses a sibling on another model, with other tools, too old, or excluded", () => {
		sibling("sib-model", { model: "claude-fable-5-2" });
		assert.equal(find(), undefined);
		rmSync(join(projectDir, "sib-model.jsonl"));
		sibling("sib-tools", { tools: [...TOOLS, "web_search"] });
		assert.equal(find(), undefined);
		rmSync(join(projectDir, "sib-tools.jsonl"));
		sibling("sib-old", { at: NOW - 56 * 60_000 });
		assert.equal(find(), undefined);
		rmSync(join(projectDir, "sib-old.jsonl"));
		sibling("sib-self");
		assert.equal(find({ excludeSessionIds: ["sib-self"] }), undefined);
	});

	it("refuses when the difference is not a small order-keeping diff", () => {
		// A part added in the middle (another AGENTS.md) forces a full update.
		const reordered = BASE.replace("# Project memory", '<project_instructions path="/x/sub/AGENTS.md">\nSub rule.\n</project_instructions>\n\n# Project memory');
		sibling("sib-1");
		assert.equal(find({ current: reordered }), undefined);
		// A large drift (the whole index rewritten) is over the share limit.
		const drifted = append(index(400).replace(/hook (\d*[02468]0) stays the same/g, "hook $1 now reads differently"));
		assert.equal(find({ current: drifted }), undefined);
		assert.ok(find({ current: drifted, maxUpdateShare: 0.5 }));
		// The whole index rewritten is a replaced part and over half the text: a full update, never reused.
		const rewritten = append(index(400).replace(/stays the same/g, "now reads differently"));
		assert.equal(find({ current: rewritten, maxUpdateShare: 1 }), undefined);
	});

	it("reads nothing when the folder does not exist", () => {
		assert.equal(find({ projectDir: join(root, "missing") }), undefined);
	});
});

describe("sibling parsing", () => {
	it("reads model, first snapshot append, first request time and tools from the head", () => {
		const path = sibling("sib-1");
		const head = readSiblingHead(path, "sib-1");
		assert.equal(head.modelId, MODEL);
		assert.equal(head.append, BASE);
		assert.equal(head.firstRequestAt, NOW - 5 * 60_000);
		assert.equal(toolSetKey(head.toolNames), toolSetKey(TOOLS));
		assert.equal(siblingRefusal(head, { modelId: MODEL, toolKey: toolSetKey(TOOLS), now: NOW, maxAgeMs: 55 * 60_000 }), undefined);
	});

	it("ignores claude.ai connector tools and the deferred placeholder when comparing tools", () => {
		assert.equal(toolSetKey(["read", "bash", "DeferredToolPlaceholder", "mcp__claude_ai_Gmail__search"]), toolSetKey(["bash", "read"]));
	});

	it("is switched by env over the setting, on by default", () => {
		assert.equal(snapshotReuseEnabled(undefined, {}), true);
		assert.equal(snapshotReuseEnabled(false, {}), false);
		assert.equal(snapshotReuseEnabled(false, { CLAUDE_BRIDGE_SNAPSHOT_REUSE: "1" }), true);
		assert.equal(snapshotReuseEnabled(true, { CLAUDE_BRIDGE_SNAPSHOT_REUSE: "0" }), false);
	});
});

describe("later turns of a session started on a sibling's prompt", () => {
	it("take the update in the launch prompt (recorded before the snapshot) as what the model holds", () => {
		sibling("sib-1");
		const reuse = find();
		// The new session's own transcript: its first prompt starts with the update.
		const path = sibling("new-1", { prompt: `${reuse.update.block}`, at: NOW });
		const records = readSessionRecords(path);
		const userRecord = records.find((record) => record.type === "user");
		userRecord.message.content = [{ type: "text", text: reuse.update.block }, { type: "text", text: "first prompt" }];
		writeFileSync(path, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
		const baseline = deliveredAppendBaseline(readSessionRecords(path));
		assert.equal(baseline.version, appendVersion(CURRENT));
		assert.equal(baseline.text, CURRENT);
		// So the second turn sends nothing, and a later memory change is a diff against the current text.
		assert.equal(pendingAppendUpdate(path, CURRENT), undefined);
		const later = CURRENT.replace("hook 7 stays the same", "hook 7 edited");
		const update = pendingAppendUpdate(path, later);
		assert.equal(update.mode, "diff");
		assert.match(update.block, /hook 7 edited/);
		assert.doesNotMatch(update.block, /hook 40/);
	});

	it("does not look past a different snapshot or a user record between copies", () => {
		const path = join(projectDir, "two-launches.jsonl");
		const other = append(index(400).replace("hook 9 stays", "hook 9 went"));
		const update = `<system_prompt_update version="${appendVersion(CURRENT)}">\nParts changed.\n\nx\n</system_prompt_update>`;
		const records = [
			{ type: "user", uuid: "u1", message: { role: "user", content: [{ type: "text", text: update }, { type: "text", text: "p" }] } },
			{ type: "attachment", uuid: "a1", attachment: { type: "prompt_snapshot", systemPrompt: ["core prompt", other] } },
			{ type: "assistant", uuid: "r1", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
			{ type: "attachment", uuid: "a2", attachment: { type: "prompt_snapshot", systemPrompt: ["core prompt", BASE] } },
		];
		writeFileSync(path, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
		assert.equal(deliveredAppendBaseline(readSessionRecords(path)).version, appendVersion(BASE));
	});

	it("does not treat an update before a response as the launch prompt", () => {
		// History converted on a rebuild ends with a response; the bridge's appended snapshot follows it.
		const path = join(projectDir, "rebuilt.jsonl");
		const records = [
			{ type: "user", uuid: "u1", message: { role: "user", content: [{ type: "text", text: `<system_prompt_update version="0123456789abcdef">\nx\n\ny\n</system_prompt_update>` }] } },
			{ type: "assistant", uuid: "r1", parentUuid: "u1", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
			{ type: "attachment", uuid: "a2", parentUuid: "r1", attachment: { type: "prompt_snapshot", systemPrompt: ["core prompt", BASE] } },
		];
		writeFileSync(path, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
		const baseline = deliveredAppendBaseline(readSessionRecords(path));
		assert.equal(baseline.version, appendVersion(BASE));
	});

	it("leaves a plain new session's baseline as its snapshot", () => {
		const path = sibling("plain");
		assert.equal(deliveredAppendBaseline(readSessionRecords(path)).version, appendVersion(BASE));
		assert.equal(parseAppendUpdateBlock("first prompt"), undefined);
	});
});
