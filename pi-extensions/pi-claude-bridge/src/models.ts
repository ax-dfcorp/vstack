// Canonical selection + display order for the model picker.
// `resolveModelId` returns the first partial match, so `opus` resolves to the first-listed opus entry.
// Extracted from index.ts so tests can import without activating the extension.

export const FABLE_MODEL_ID = "claude-fable-5-1";
export const FABLE_5_MODEL_ID = "claude-fable-5";
// Fable 5.2 (2026-11-09, Claude Code 2.1.321+): listed after 5.1 so the
// `fable` alias keeps resolving to 5.1; selected by its full id.
export const FABLE_5_2_MODEL_ID = "claude-fable-5-2";
// Opus 5.5 is the preferred implementation model (Claude Code 2.1.280+ / Agent
// SDK 0.3.280+ know its id; older CLIs treat it as an unrecognized model and
// assume a 200k window). No Opus is a Fable fallback: a Fable request never
// changes model, on any path (no SDK `fallbackModel`, no router substitution).
// Fable is the reason for the subscription; when its allowance is spent the
// session waits for the reset.
export const OPUS_5_5_MODEL_ID = "claude-opus-5-5";
// Opus 5.6 and Sonnet 5.6 (2026-12-21, Claude Code 2.1.354+ / Agent SDK
// 0.3.354+): listed ahead of their 5.5 entries so the `opus` and `sonnet`
// shortcuts resolve to 5.6; the 5.5 ids stay registered for saved sessions.
// 5.6 thinking blocks are bound to the conversation prefix and the producing
// account; Claude Code itself retries a binding rejection without them.
export const OPUS_5_6_MODEL_ID = "claude-opus-5-6";
export const SONNET_5_6_MODEL_ID = "claude-sonnet-5-6";
export const OPUS_4_8_MODEL_ID = "claude-opus-4-8";
export const OPUS_5_MODEL_ID = "claude-opus-5";
export const SONNET_5_MODEL_ID = "claude-sonnet-5";

export const MODEL_IDS_IN_ORDER = [
	FABLE_MODEL_ID,
	FABLE_5_2_MODEL_ID,
	FABLE_5_MODEL_ID,
	OPUS_5_6_MODEL_ID,
	OPUS_5_5_MODEL_ID,
	OPUS_4_8_MODEL_ID,
	OPUS_5_MODEL_ID,
	"claude-opus-4-7",
	"claude-opus-4-6",
	SONNET_5_6_MODEL_ID,
	"claude-sonnet-5-5",
	SONNET_5_MODEL_ID,
	"claude-sonnet-4-6",
	"claude-haiku-5-5",
	"claude-haiku-4-5",
];

type BridgeModelMetadata = {
	id: string;
	name: string;
	reasoning: boolean;
	thinkingLevelMap?: Record<string, string | null>;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
};

const CLAUDE_FIVE_LEVEL_EFFORT_MAP = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};
const CLAUDE_FIVE_LEVEL_MODEL_IDS = new Set([
	SONNET_5_6_MODEL_ID,
	"claude-sonnet-5-5",
	"claude-haiku-5-5",
	FABLE_MODEL_ID,
	FABLE_5_2_MODEL_ID,
	FABLE_5_MODEL_ID,
	OPUS_5_6_MODEL_ID,
	OPUS_5_5_MODEL_ID,
	OPUS_4_8_MODEL_ID,
	OPUS_5_MODEL_ID,
]);

const FALLBACK_MODELS: Record<string, BridgeModelMetadata> = {
	[FABLE_MODEL_ID]: {
		id: FABLE_MODEL_ID,
		name: "Claude Fable 5.1",
		reasoning: true,
		thinkingLevelMap: CLAUDE_FIVE_LEVEL_EFFORT_MAP,
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[FABLE_5_2_MODEL_ID]: {
		id: FABLE_5_2_MODEL_ID,
		name: "Claude Fable 5.2",
		reasoning: true,
		thinkingLevelMap: CLAUDE_FIVE_LEVEL_EFFORT_MAP,
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[FABLE_5_MODEL_ID]: {
		id: FABLE_5_MODEL_ID,
		name: "Claude Fable 5",
		reasoning: true,
		thinkingLevelMap: CLAUDE_FIVE_LEVEL_EFFORT_MAP,
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[OPUS_5_6_MODEL_ID]: {
		id: OPUS_5_6_MODEL_ID,
		name: "Claude Opus 5.6",
		reasoning: true,
		thinkingLevelMap: CLAUDE_FIVE_LEVEL_EFFORT_MAP,
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[OPUS_5_5_MODEL_ID]: {
		id: OPUS_5_5_MODEL_ID,
		name: "Claude Opus 5.5",
		reasoning: true,
		thinkingLevelMap: CLAUDE_FIVE_LEVEL_EFFORT_MAP,
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[OPUS_4_8_MODEL_ID]: {
		id: OPUS_4_8_MODEL_ID,
		name: "Claude Opus 4.8",
		reasoning: true,
		thinkingLevelMap: CLAUDE_FIVE_LEVEL_EFFORT_MAP,
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[OPUS_5_MODEL_ID]: {
		id: OPUS_5_MODEL_ID,
		name: "Claude Opus 5",
		reasoning: true,
		thinkingLevelMap: CLAUDE_FIVE_LEVEL_EFFORT_MAP,
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[SONNET_5_MODEL_ID]: {
		id: SONNET_5_MODEL_ID,
		name: "Claude Sonnet 5",
		reasoning: true,
		thinkingLevelMap: { xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	[SONNET_5_6_MODEL_ID]: {
		id: SONNET_5_6_MODEL_ID,
		name: "Claude Sonnet 5.6",
		reasoning: true,
		thinkingLevelMap: CLAUDE_FIVE_LEVEL_EFFORT_MAP,
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	// Sonnet 5.5 (2026-09-28): effort levels low..max, 1M window, 128k output.
	"claude-sonnet-5-5": {
		id: "claude-sonnet-5-5",
		name: "Claude Sonnet 5.5",
		reasoning: true,
		thinkingLevelMap: CLAUDE_FIVE_LEVEL_EFFORT_MAP,
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	// Haiku 5.5 (2026-10-07): first Haiku with an effort setting, 1M window.
	// Research-worker fallback candidate in pi-local's roster (researchWorker).
	"claude-haiku-5-5": {
		id: "claude-haiku-5-5",
		name: "Claude Haiku 5.5",
		reasoning: true,
		thinkingLevelMap: CLAUDE_FIVE_LEVEL_EFFORT_MAP,
		input: ["text", "image"],
		contextWindow: 1000000,
		maxTokens: 128000,
	},
};

// Human label for model-change notices (Claude Code's own model_refusal_fallback
// event); the raw id is the last-resort label so an unmapped id still reads.
export function modelDisplayName(modelId: string): string {
	return FALLBACK_MODELS[modelId]?.name ?? modelId;
}

// Project pi-ai's model entries down to the fields pi's registerProvider expects,
// keep MODEL_IDS_IN_ORDER ordering, and fill bridge-owned future IDs when pi-ai
// has not shipped metadata for them yet. Unknown missing IDs are still dropped.
export function buildModels<T extends { id: string; [key: string]: any }>(piAiModels: T[]) {
	return MODEL_IDS_IN_ORDER
		.map((id) => piAiModels.find((m) => m.id === id) ?? FALLBACK_MODELS[id])
		.filter((m) => m != null)
		// Forward thinkingLevelMap so per-model overrides (e.g. opus-4-7 mapping
		// xhigh→xhigh instead of xhigh→max) are visible to the effort lookup.
		.map(({ id, name, reasoning, input, contextWindow, maxTokens, thinkingLevelMap }) => ({
			id,
			name,
			reasoning,
			input,
			contextWindow,
			maxTokens,
			thinkingLevelMap: CLAUDE_FIVE_LEVEL_MODEL_IDS.has(id)
				? CLAUDE_FIVE_LEVEL_EFFORT_MAP
				: thinkingLevelMap,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		}));
}

export function resolveModelId(models: Array<{ id: string }>, input: string): string {
	const lower = input.toLowerCase();
	const match = models.find((m) => m.id === lower || m.id.includes(lower));
	return match ? match.id : input;
}
