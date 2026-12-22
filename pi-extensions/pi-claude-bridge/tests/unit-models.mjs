/**
 * Tests for MODELS construction + resolveModelId.
 * Pins: opus shortcut resolves to whichever opus is first in MODEL_IDS_IN_ORDER,
 * projection strips pi-ai's baseUrl/api/provider/headers, and ordering is preserved.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FABLE_5_2_MODEL_ID, FABLE_5_MODEL_ID, OPUS_4_8_MODEL_ID, OPUS_5_5_MODEL_ID, OPUS_5_6_MODEL_ID, SONNET_5_6_MODEL_ID, FABLE_MODEL_ID, MODEL_IDS_IN_ORDER, OPUS_5_MODEL_ID, SONNET_5_MODEL_ID, buildModels, modelDisplayName, resolveModelId } from "../src/models.js";

// Simulated pi-ai registry entry — extra fields mimic the ones pi-ai exposes
// that must not leak into the provider-registered MODELS array.
const CLAUDE_FIVE_LEVEL_EFFORT_MAP = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

const mockPiAiModel = (id) => ({
	id, name: id, reasoning: true, input: ["text"], cost: { input: 1, output: 1 },
	contextWindow: 200000, maxTokens: 8000,
	thinkingLevelMap: { xhigh: id === "claude-opus-4-8" ? "xhigh" : "max" },
	// Leaky fields that should be stripped by the projection:
	baseUrl: "https://api.anthropic.com", api: "anthropic", provider: "anthropic",
	headers: { "x-api-key": "LEAK" },
});

describe("MODELS projection", () => {
	it("strips baseUrl/api/provider/headers", () => {
		const models = buildModels(MODEL_IDS_IN_ORDER.map(mockPiAiModel));
		for (const m of models) {
			assert.equal(m.baseUrl, undefined);
			assert.equal(m.api, undefined);
			assert.equal(m.provider, undefined);
			assert.equal(m.headers, undefined);
		}
	});

	it("preserves MODEL_IDS_IN_ORDER ordering", () => {
		const models = buildModels(MODEL_IDS_IN_ORDER.map(mockPiAiModel));
		assert.deepEqual(models.map((m) => m.id), MODEL_IDS_IN_ORDER);
	});

	it("lists Fable 5.1 first, then Fable 5.2 and Fable 5, and preserves the implementation order", () => {
		const models = buildModels(MODEL_IDS_IN_ORDER.map(mockPiAiModel));
		assert.equal(models[0]?.id, FABLE_MODEL_ID);
		assert.equal(models[1]?.id, FABLE_5_2_MODEL_ID);
		assert.equal(models[2]?.id, FABLE_5_MODEL_ID);
		assert.equal(models[3]?.id, OPUS_5_6_MODEL_ID);
		assert.equal(models[4]?.id, OPUS_5_5_MODEL_ID);
		assert.equal(models[5]?.id, OPUS_4_8_MODEL_ID);
		assert.equal(models[6]?.id, OPUS_5_MODEL_ID);
	});

	it("fills bridge-owned future IDs missing from pi-ai and drops unknown missing IDs", () => {
		const models = buildModels([mockPiAiModel("claude-haiku-4-5")]);
		assert.deepEqual(models.map((m) => m.id), ["claude-fable-5-1", "claude-fable-5-2", "claude-fable-5", "claude-opus-5-6", "claude-opus-5-5", "claude-opus-4-8", "claude-opus-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-sonnet-5", "claude-haiku-5-5", "claude-haiku-4-5"]);
		assert.equal(models.find((m) => m.id === "claude-fable-5-1")?.name, "Claude Fable 5.1");
		assert.equal(models.find((m) => m.id === "claude-fable-5-1")?.contextWindow, 1000000);
		assert.equal(models.find((m) => m.id === "claude-opus-4-8")?.maxTokens, 128000);
		assert.equal(models.find((m) => m.id === "claude-opus-5-5")?.name, "Claude Opus 5.5");
		assert.equal(models.find((m) => m.id === "claude-opus-5-5")?.contextWindow, 1000000);
		assert.equal(models.find((m) => m.id === "claude-opus-5-5")?.maxTokens, 128000);
		assert.deepEqual(models.find((m) => m.id === "claude-opus-5-5")?.thinkingLevelMap, CLAUDE_FIVE_LEVEL_EFFORT_MAP);
		for (const [id, name] of [["claude-opus-5-6", "Claude Opus 5.6"], ["claude-sonnet-5-6", "Claude Sonnet 5.6"]]) {
			const m = models.find((x) => x.id === id);
			assert.equal(m?.name, name);
			assert.equal(m?.contextWindow, 1000000);
			assert.equal(m?.maxTokens, 128000);
			assert.deepEqual(m?.thinkingLevelMap, CLAUDE_FIVE_LEVEL_EFFORT_MAP);
		}
		assert.equal(models.find((m) => m.id === "claude-opus-5")?.name, "Claude Opus 5");
		assert.equal(models.find((m) => m.id === "claude-sonnet-5")?.name, "Claude Sonnet 5");
		assert.equal(models.find((m) => m.id === "claude-sonnet-5")?.contextWindow, 1000000);
		assert.deepEqual(models.find((m) => m.id === "claude-fable-5")?.thinkingLevelMap, CLAUDE_FIVE_LEVEL_EFFORT_MAP);
		assert.deepEqual(models.find((m) => m.id === "claude-opus-5")?.thinkingLevelMap, CLAUDE_FIVE_LEVEL_EFFORT_MAP);
		assert.deepEqual(models.find((m) => m.id === "claude-sonnet-5")?.thinkingLevelMap, { xhigh: "xhigh", max: "max" });
	});

	it("enforces native Claude effort levels over stale pi-ai aliases", () => {
		const models = buildModels([{
			...mockPiAiModel("claude-fable-5"),
			name: "Registry Fable",
			contextWindow: 123,
			maxTokens: 456,
			thinkingLevelMap: { xhigh: "max" },
		}]);
		const fable = models.find((m) => m.id === "claude-fable-5");
		assert.equal(fable?.name, "Registry Fable");
		assert.equal(fable?.contextWindow, 123);
		assert.equal(fable?.maxTokens, 456);
		assert.deepEqual(fable?.thinkingLevelMap, CLAUDE_FIVE_LEVEL_EFFORT_MAP);
	});

	it("zeros out cost regardless of pi-ai pricing", () => {
		const models = buildModels(MODEL_IDS_IN_ORDER.map(mockPiAiModel));
		for (const m of models) {
			assert.deepEqual(m.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		}
	});

	it("publishes only low through max for Fable and Opus models", () => {
		const models = buildModels(MODEL_IDS_IN_ORDER.map(mockPiAiModel));
		for (const id of [FABLE_MODEL_ID, FABLE_5_2_MODEL_ID, FABLE_5_MODEL_ID, OPUS_5_6_MODEL_ID, SONNET_5_6_MODEL_ID, OPUS_5_5_MODEL_ID, OPUS_4_8_MODEL_ID, OPUS_5_MODEL_ID]) {
			assert.deepEqual(models.find((m) => m.id === id)?.thinkingLevelMap, CLAUDE_FIVE_LEVEL_EFFORT_MAP);
		}
	});
});

describe("resolveModelId", () => {
	const models = buildModels(MODEL_IDS_IN_ORDER.map(mockPiAiModel));

	it("opus shortcut resolves to claude-opus-5-6", () => {
		assert.equal(resolveModelId(models, "opus"), OPUS_5_6_MODEL_ID);
	});

	it("5.5 ids stay selectable by full ID", () => {
		assert.equal(resolveModelId(models, "claude-opus-5-5"), OPUS_5_5_MODEL_ID);
		assert.equal(resolveModelId(models, "claude-sonnet-5-5"), "claude-sonnet-5-5");
	});

	it("older opus IDs stay selectable by full ID despite the shortcut moving", () => {
		assert.equal(resolveModelId(models, "claude-opus-4-8"), OPUS_4_8_MODEL_ID);
		assert.equal(resolveModelId(models, "claude-opus-4-7"), "claude-opus-4-7");
	});

	it("fable shortcut resolves to claude-fable-5-1", () => {
		assert.equal(resolveModelId(models, "fable"), FABLE_MODEL_ID);
	});

	it("sonnet shortcut resolves to claude-sonnet-5-6", () => {
		assert.equal(resolveModelId(models, "sonnet"), SONNET_5_6_MODEL_ID);
	});

	it("haiku shortcut resolves to claude-haiku-5-5", () => {
		assert.equal(resolveModelId(models, "haiku"), "claude-haiku-5-5");
	});

	it("full ID passes through unchanged", () => {
		assert.equal(resolveModelId(models, "claude-opus-4-6"), "claude-opus-4-6");
	});

	it("falls through to input when no match", () => {
		assert.equal(resolveModelId(models, "gpt-9"), "gpt-9");
	});

	it("labels every curated Fable and Opus model", () => {
		for (const id of [FABLE_MODEL_ID, FABLE_5_MODEL_ID, OPUS_5_5_MODEL_ID, OPUS_4_8_MODEL_ID]) {
			assert.notEqual(modelDisplayName(id), id);
		}
		assert.equal(modelDisplayName(OPUS_5_5_MODEL_ID), "Claude Opus 5.5");
		assert.equal(modelDisplayName(OPUS_5_6_MODEL_ID), "Claude Opus 5.6");
		assert.equal(modelDisplayName(SONNET_5_6_MODEL_ID), "Claude Sonnet 5.6");
		assert.equal(modelDisplayName(OPUS_5_MODEL_ID), "Claude Opus 5");
		assert.equal(modelDisplayName("gpt-9"), "gpt-9");
	});
});
