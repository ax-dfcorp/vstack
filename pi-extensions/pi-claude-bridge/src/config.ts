// User-facing extension config. Legacy config is loaded from
// ~/.pi/agent/claude-bridge.json and .pi/claude-bridge.json. vstack extension
// manager config is loaded from settings.json and overrides legacy files in
// normal Pi sessions. Isolated embedding hosts consume only the authoritative
// user claude-bridge.json and never read extension-manager settings.

import type { SettingSource } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve, sep } from "path";

export const PACKAGE_ID = "@vanillagreen/pi-claude-bridge";

/**
 * Registry the vstack extension manager reads to display the value an
 * extension actually resolves for a manifest key, for extensions whose config
 * has channels the manager does not own. Keyed by package id.
 */
const EXTERNAL_CONFIG_RESOLVER_SYMBOL = Symbol.for("vstack.pi.extension-config-resolver");

export interface KeepWarmConfig {
	/** Default true. */
	enabled?: boolean;
	/** Minutes of silence after the last real request before the warm-up (default 53; 1-59). */
	afterMinutes?: number;
	/** Only conversations whose last request carried at least this many tokens (default 100000). */
	minContextTokens?: number;
	/** Warm-ups per idle stretch (default 1). */
	maxWarms?: number;
}

export interface IdleCompactConfig {
	/** Default false. `CLAUDE_BRIDGE_IDLE_COMPACT=0|1` overrides it. */
	enabled?: boolean;
	/** Minutes since the conversation's last cache refresh after which its cache counts as expired (default 60; 60-1440). */
	idleMinutes?: number;
	/** Only conversations whose last request carried at least this many tokens (see idle-compact.ts for the default). */
	minContextTokens?: number;
	/** Session model ids it applies to (default the Fable models). */
	models?: string[];
}

export type BridgeEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface SummaryModelOverride {
	model: string;
	effort?: BridgeEffortLevel;
}

const VALID_EFFORT_LEVELS = new Set<BridgeEffortLevel>(["low", "medium", "high", "xhigh", "max"]);

/**
 * Per-session control over claude.ai connector WRITE tools when connectors are
 * enabled. `deny` (default) hides Gmail/Calendar/Drive mutating tools so
 * connector chat sessions are read-only; `allow` exposes them (used only by the
 * one-shot approved-write executor). Reads are always available.
 */
export type ConnectorWriteMode = "deny" | "allow";

export interface Config {
	enabled?: boolean;
	/** Low-level Claude Agent SDK plumbing. Most users won't need these. */
	provider?: {
		appendSystemPrompt?: boolean;
		/**
		 * Offer Pi's tools to Claude under their own names (`bash`) instead of
		 * `mcp__custom-tools__bash` (tool-names.ts). Default on. Applies to Pi
		 * sessions whose first Claude turn comes after the change; a session keeps
		 * the names it started with.
		 */
		bareToolNames?: boolean;
		/** Enable Claude Code fast mode for bridge requests. */
		fastMode?: boolean;
		/**
		 * Start a new session on a young sibling's recorded system prompt (same
		 * account, folder, model and tools) and deliver the small difference to
		 * the current append in the first prompt, so the sibling's prompt cache is
		 * read instead of written again (snapshot-reuse.ts). Default on;
		 * CLAUDE_BRIDGE_SNAPSHOT_REUSE=0|1 wins.
		 */
		snapshotReuse?: boolean;
		/**
		 * Show the notes Claude writes for the user between tool calls as text
		 * when the API returns them as thinking blocks (narration.ts). Default
		 * on; CLAUDE_BRIDGE_SHOW_NARRATION=0|1 wins.
		 */
		showNarration?: boolean;
		/** Force this Claude Code effort level for every bridge request. */
		forceEffort?: BridgeEffortLevel;
		/** Per-model Claude Code effort overrides keyed by model id (e.g. claude-opus-4-8). */
		modelEffortOverrides?: Record<string, BridgeEffortLevel>;
		/**
		 * Compaction and branch summaries of a session on the key model are written
		 * by another bridge model, e.g. {"claude-fable-*":{"model":"claude-opus-5-6","effort":"high"}}.
		 * A key ending in `*` matches every model id starting with the rest (later
		 * Fable versions included); an exact key wins over it.
		 * The session's own model writes the summary when the substitute has no
		 * account, would share the session's account, or fails before any output.
		 */
		summaryModelOverrides?: Record<string, SummaryModelOverride>;
		/**
		 * Side questions (/btw) are answered by this bridge model whatever the
		 * session model is, e.g. {"model":"claude-sonnet-5-6","effort":"high"}.
		 * The session's own model answers when this is unset, names the session
		 * model, or fails.
		 */
		sideQuestionModel?: SummaryModelOverride;
		settingSources?: SettingSource[];
		strictMcpConfig?: boolean;
		pathToClaudeCodeExecutable?: string;
		/**
		 * Expose the authenticated Claude account's claude.ai cloud MCP
		 * connectors (Gmail / Google Calendar / Google Drive, etc.) to the model.
		 * Off by default so Pi owns tool execution and tokens stay lean. Also
		 * settable via the CLAUDE_BRIDGE_ENABLE_CONNECTORS env var (env OR config
		 * enables it). See docs/plans/claude-bridge-google-connectors.md.
		 */
		enableConnectors?: boolean;
		/**
		 * When connectors are enabled, whether their WRITE tools
		 * (create/update/delete/label/etc.) are exposed. Defaults to `deny`
		 * (read-only), enforced two ways: known write tools are removed from the
		 * model's context (disallowedTools by exact id), and a PreToolUse hook
		 * blocks any connector write tool by name prefix at call time (covers
		 * future write tools). `allow` disables both — intended ONLY for a
		 * one-shot approved-write executor process. Also settable via
		 * CLAUDE_BRIDGE_CONNECTOR_WRITE=deny|allow (env wins over config). Any
		 * value but exact `allow` is treated as `deny`. Ignored when connectors
		 * are disabled.
		 */
		connectorWriteMode?: ConnectorWriteMode;
		/**
		 * One cache-keeping request after a long idle (keep-warm.ts): a large
		 * conversation's prompt cache expires 60 minutes after its last request,
		 * and the next turn then re-writes all of it.
		 */
		keepWarm?: KeepWarmConfig;
		/**
		 * Summarize a large conversation before the user's next message when its
		 * prompt cache has expired (idle-compact.ts). Off by default.
		 */
		idleCompact?: IdleCompactConfig;
	};
	/** Extra Pi context forwarded to Claude Code on top of AGENTS.md + skills. */
	promptContext?: {
		includeAppendSystemPromptMd?: boolean;
		includeProjectAgentsHook?: boolean;
		includeTaskPanelHook?: boolean;
		includeCavemanHook?: boolean;
	};
}

type SettingsRecord = Record<string, unknown>;

function expandHome(input: string): string {
	if (input === "~") return homedir();
	if (input.startsWith("~/")) return join(homedir(), input.slice(2));
	return input;
}

/**
 * The Pi agent config dir: `PI_CODING_AGENT_DIR` when set, else `~/.pi/agent`.
 * Every bridge default that used to hardcode `~/.pi/agent` routes through this
 * so a host app that owns the agent dir owns those paths too.
 */
export function piUserDir(): string {
	return resolve(expandHome(process.env.PI_CODING_AGENT_DIR?.trim() || "~/.pi/agent"));
}

/**
 * Isolated mode (`CLAUDE_BRIDGE_ISOLATED=1`): a host app embedding the bridge
 * declares that nothing outside its explicitly configured dirs may be read.
 * Disables every cwd/home discovery fallback — all AGENTS.md discovery,
 * extension-manager settings, project `.pi/` settings + claude-bridge.json,
 * project APPEND_SYSTEM.md, and the `$PATH` claude executable search. Bridge
 * configuration comes only from `piUserDir()/claude-bridge.json` and any
 * explicitly configured executable path.
 * Default (unset) behavior for normal pi CLI users is unchanged.
 */
export function isolatedFromEnv(): boolean {
	const v = (process.env.CLAUDE_BRIDGE_ISOLATED ?? "").trim().toLowerCase();
	return v === "1" || v === "true" || v === "yes" || v === "on";
}

function asRecord(value: unknown): SettingsRecord | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as SettingsRecord : undefined;
}

function mergeDeep<T extends SettingsRecord>(target: T, source: SettingsRecord): T {
	for (const [key, value] of Object.entries(source)) {
		const current = asRecord(target[key]);
		const incoming = asRecord(value);
		if (current && incoming) target[key as keyof T] = mergeDeep({ ...current }, incoming) as T[keyof T];
		else target[key as keyof T] = value as T[keyof T];
	}
	return target;
}

function projectSettingsPath(cwd: string): string {
	let current = resolve(cwd);
	while (true) {
		const candidate = join(current, ".pi", "settings.json");
		if (existsSync(candidate)) return candidate;
		if (existsSync(join(current, ".pi")) || existsSync(join(current, ".git")) || existsSync(join(current, ".vstack-lock.json"))) return candidate;
		const parent = dirname(current);
		if (parent === current) return join(resolve(cwd), ".pi", "settings.json");
		current = parent;
	}
}

const PROJECT_TRUST_SYMBOL = Symbol.for("vstack.pi.project-trust");

interface ProjectTrustRegistry {
	projectSettings?: Map<string, boolean>;
}

function projectTrustRegistry(): ProjectTrustRegistry {
	const host = globalThis as unknown as Record<PropertyKey, ProjectTrustRegistry | undefined>;
	const existing = host[PROJECT_TRUST_SYMBOL];
	if (existing) return existing;
	const created: ProjectTrustRegistry = {};
	host[PROJECT_TRUST_SYMBOL] = created;
	return created;
}

export function recordProjectTrust(ctx: { cwd?: string; isProjectTrusted?: () => boolean }): void {
	if (!ctx.cwd) return;
	// Isolated mode never reads project config, so recording trust would only
	// run the cwd-ancestor `.pi/settings.json` walk (a filesystem probe outside
	// the host-owned dirs) for a result nothing consumes. Skip it entirely.
	if (isolatedFromEnv()) return;
	let trusted = true;
	try {
		trusted = ctx.isProjectTrusted?.() === true;
	} catch {
		trusted = false;
	}
	const registry = projectTrustRegistry();
	if (!registry.projectSettings) registry.projectSettings = new Map();
	registry.projectSettings.set(projectSettingsPath(ctx.cwd), trusted);
}

function projectSettingsTrusted(settingsPath: string): boolean {
	return projectTrustRegistry().projectSettings?.get(settingsPath) === true;
}


function settingsPaths(cwd: string): string[] {
	const user = join(piUserDir(), "settings.json");
	// An embedding host may have to share PI_CODING_AGENT_DIR with an in-process
	// Pi SDK. In isolated mode, settings.json is therefore not authoritative and
	// must not be consulted even at user scope.
	if (isolatedFromEnv()) return [];
	const project = projectSettingsPath(cwd);
	return projectSettingsTrusted(project) ? [user, project] : [user];
}

export function tryParseJson(path: string): Partial<Config> {
	if (!existsSync(path)) return {};
	try {
		return JSON.parse(readFileSync(path, "utf-8"));
	} catch {
		// Malformed optional config should not write raw terminal diagnostics;
		// stdout/stderr output can corrupt active Pi TUI widgets.
		return {};
	}
}

function readManagerConfigPaths(paths: string[]): SettingsRecord {
	const merged: SettingsRecord = {};
	for (const path of paths) {
		if (!existsSync(path)) continue;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			const configRoot = asRecord(asRecord(asRecord(parsed?.vstack)?.extensionManager)?.config);
			const config = asRecord(configRoot?.[PACKAGE_ID]);
			if (config) mergeDeep(merged, config);
		} catch {
			// Ignore malformed optional manager config; Pi will surface settings issues elsewhere.
		}
	}
	return merged;
}

function readManagerConfig(cwd: string): SettingsRecord {
	return readManagerConfigPaths(settingsPaths(cwd));
}

function boolFrom(raw: SettingsRecord, key: string): boolean | undefined {
	return typeof raw[key] === "boolean" ? raw[key] as boolean : undefined;
}

function stringFrom(raw: SettingsRecord, key: string): string | undefined {
	const value = raw[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function hasOwn(raw: SettingsRecord, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(raw, key);
}

export function normalizeConnectorWriteMode(value: unknown): ConnectorWriteMode | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "deny" || normalized === "allow") return normalized;
	return undefined;
}

export function normalizeEffortLevel(value: unknown): BridgeEffortLevel | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "" || normalized === "none" || normalized === "auto" || normalized === "default") return undefined;
	return VALID_EFFORT_LEVELS.has(normalized as BridgeEffortLevel) ? normalized as BridgeEffortLevel : undefined;
}

export function normalizeModelEffortOverrides(value: unknown): Record<string, BridgeEffortLevel> | undefined {
	let source: unknown = value;
	if (typeof source === "string") {
		const trimmed = source.trim();
		if (!trimmed || trimmed === "{}") return undefined;
		try {
			source = JSON.parse(trimmed);
		} catch {
			return undefined;
		}
	}
	const record = asRecord(source);
	if (!record) return undefined;

	const out: Record<string, BridgeEffortLevel> = {};
	for (const [modelId, rawEffort] of Object.entries(record)) {
		const key = modelId.trim();
		const effort = normalizeEffortLevel(rawEffort);
		if (key && effort) out[key] = effort;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Accepts an object or its JSON text; a value is a model id or { model, effort }. */
export function normalizeSummaryModelOverrides(value: unknown): Record<string, SummaryModelOverride> | undefined {
	let source: unknown = value;
	if (typeof source === "string") {
		const trimmed = source.trim();
		if (!trimmed || trimmed === "{}") return undefined;
		try {
			source = JSON.parse(trimmed);
		} catch {
			return undefined;
		}
	}
	const record = asRecord(source);
	if (!record) return undefined;

	const out: Record<string, SummaryModelOverride> = {};
	for (const [modelId, rawValue] of Object.entries(record)) {
		const key = modelId.trim();
		const entry = typeof rawValue === "string" ? { model: rawValue } : asRecord(rawValue);
		const model = typeof entry?.model === "string" ? entry.model.trim() : "";
		if (!key || !model) continue;
		const effort = normalizeEffortLevel(entry?.effort);
		out[key] = effort ? { model, effort } : { model };
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeSideQuestionModel(value: unknown): SummaryModelOverride | undefined {
	let source: unknown = value;
	if (typeof source === "string") {
		const trimmed = source.trim();
		if (!trimmed) return undefined;
		if (trimmed.startsWith("{")) {
			try {
				source = JSON.parse(trimmed);
			} catch {
				return undefined;
			}
		} else {
			return { model: trimmed };
		}
	}
	const entry = asRecord(source);
	const model = typeof entry?.model === "string" ? entry.model.trim() : "";
	if (!model) return undefined;
	const effort = normalizeEffortLevel(entry?.effort);
	return effort ? { model, effort } : { model };
}

function boundedNumber(value: unknown, min: number, max: number): number | undefined {
	const number = typeof value === "string" && value.trim() ? Number(value) : value;
	return typeof number === "number" && Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : undefined;
}

export function normalizeKeepWarm(value: unknown): KeepWarmConfig | undefined {
	const record = asRecord(value);
	if (!record) return undefined;
	const out: KeepWarmConfig = {};
	if (typeof record.enabled === "boolean") out.enabled = record.enabled;
	const afterMinutes = boundedNumber(record.afterMinutes, 1, 59);
	if (afterMinutes !== undefined) out.afterMinutes = afterMinutes;
	const minContextTokens = boundedNumber(record.minContextTokens, 0, 10_000_000);
	if (minContextTokens !== undefined) out.minContextTokens = Math.round(minContextTokens);
	const maxWarms = boundedNumber(record.maxWarms, 0, 10);
	if (maxWarms !== undefined) out.maxWarms = Math.floor(maxWarms);
	return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeIdleCompact(value: unknown): IdleCompactConfig | undefined {
	const record = asRecord(value);
	if (!record) return undefined;
	const out: IdleCompactConfig = {};
	if (typeof record.enabled === "boolean") out.enabled = record.enabled;
	const idleMinutes = boundedNumber(record.idleMinutes, 60, 1440);
	if (idleMinutes !== undefined) out.idleMinutes = idleMinutes;
	const minContextTokens = boundedNumber(record.minContextTokens, 0, 10_000_000);
	if (minContextTokens !== undefined) out.minContextTokens = Math.round(minContextTokens);
	const rawModels = typeof record.models === "string" ? record.models.split(",") : record.models;
	if (Array.isArray(rawModels)) {
		const models = rawModels.filter((model): model is string => typeof model === "string").map((model) => model.trim()).filter(Boolean);
		out.models = [...new Set(models)];
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeProviderConfig(provider: Config["provider"] | undefined): Config["provider"] {
	if (!provider) return {};
	const raw = provider as SettingsRecord;
	const out: Config["provider"] = { ...provider };
	const forceEffort = normalizeEffortLevel(raw.forceEffort);
	if (forceEffort) out.forceEffort = forceEffort;
	else delete out.forceEffort;
	const modelEffortOverrides = normalizeModelEffortOverrides(raw.modelEffortOverrides);
	if (modelEffortOverrides) out.modelEffortOverrides = modelEffortOverrides;
	else delete out.modelEffortOverrides;
	const summaryModelOverrides = normalizeSummaryModelOverrides(raw.summaryModelOverrides);
	if (summaryModelOverrides) out.summaryModelOverrides = summaryModelOverrides;
	else delete out.summaryModelOverrides;
	const sideQuestionModel = normalizeSideQuestionModel(raw.sideQuestionModel);
	if (sideQuestionModel) out.sideQuestionModel = sideQuestionModel;
	else delete out.sideQuestionModel;
	// Fail closed: legacy config files are merged raw, so an unvalidated
	// connectorWriteMode (e.g. "Deny", "read-only", true) must not slip through as
	// a truthy non-"allow" value. Drop anything that isn't exactly deny/allow so
	// the resolver falls back to the default deny.
	const connectorWriteMode = normalizeConnectorWriteMode(raw.connectorWriteMode);
	if (connectorWriteMode) out.connectorWriteMode = connectorWriteMode;
	else delete out.connectorWriteMode;
	const keepWarm = normalizeKeepWarm(raw.keepWarm);
	if (keepWarm) out.keepWarm = keepWarm;
	else delete out.keepWarm;
	const idleCompact = normalizeIdleCompact(raw.idleCompact);
	if (idleCompact) out.idleCompact = idleCompact;
	else delete out.idleCompact;
	return out;
}

function managerToConfig(raw: SettingsRecord): Partial<Config> {
	const provider: Config["provider"] = {};
	const promptContext: Config["promptContext"] = {};

	const appendSystemPrompt = boolFrom(raw, "appendSystemPrompt");
	if (appendSystemPrompt !== undefined) provider.appendSystemPrompt = appendSystemPrompt;
	const bareToolNames = boolFrom(raw, "bareToolNames");
	if (bareToolNames !== undefined) provider.bareToolNames = bareToolNames;
	const fastMode = boolFrom(raw, "fastMode");
	if (fastMode !== undefined) provider.fastMode = fastMode;
	const snapshotReuse = boolFrom(raw, "snapshotReuse");
	if (snapshotReuse !== undefined) provider.snapshotReuse = snapshotReuse;
	const showNarration = boolFrom(raw, "showNarration");
	if (showNarration !== undefined) provider.showNarration = showNarration;
	if (hasOwn(raw, "forceEffort")) {
		provider.forceEffort = normalizeEffortLevel(raw.forceEffort);
	}
	if (hasOwn(raw, "modelEffortOverrides")) {
		provider.modelEffortOverrides = normalizeModelEffortOverrides(raw.modelEffortOverrides);
	}
	if (hasOwn(raw, "summaryModelOverrides")) {
		provider.summaryModelOverrides = normalizeSummaryModelOverrides(raw.summaryModelOverrides);
	}
	if (hasOwn(raw, "sideQuestionModel")) {
		provider.sideQuestionModel = normalizeSideQuestionModel(raw.sideQuestionModel);
	}
	const strictMcpConfig = boolFrom(raw, "strictMcpConfig");
	if (strictMcpConfig !== undefined) provider.strictMcpConfig = strictMcpConfig;
	const enableConnectors = boolFrom(raw, "enableConnectors");
	if (enableConnectors !== undefined) provider.enableConnectors = enableConnectors;
	const connectorWriteMode = normalizeConnectorWriteMode(raw.connectorWriteMode);
	if (connectorWriteMode) provider.connectorWriteMode = connectorWriteMode;
	const claudePath = stringFrom(raw, "pathToClaudeCodeExecutable");
	if (claudePath) provider.pathToClaudeCodeExecutable = claudePath;
	const keepWarm = normalizeKeepWarm({
		enabled: raw["keepWarm.enabled"],
		afterMinutes: raw["keepWarm.afterMinutes"],
		minContextTokens: raw["keepWarm.minContextTokens"],
		maxWarms: raw["keepWarm.maxWarms"],
	});
	if (keepWarm) provider.keepWarm = keepWarm;
	const idleCompact = normalizeIdleCompact({
		enabled: raw["idleCompact.enabled"],
		idleMinutes: raw["idleCompact.idleMinutes"],
		minContextTokens: raw["idleCompact.minContextTokens"],
		models: raw["idleCompact.models"],
	});
	if (idleCompact) provider.idleCompact = idleCompact;

	const includeAppendSystemPromptMd = boolFrom(raw, "includeAppendSystemPromptMd");
	if (includeAppendSystemPromptMd !== undefined) promptContext.includeAppendSystemPromptMd = includeAppendSystemPromptMd;
	const includeProjectAgentsHook = boolFrom(raw, "includeProjectAgentsHook");
	if (includeProjectAgentsHook !== undefined) promptContext.includeProjectAgentsHook = includeProjectAgentsHook;
	const includeTaskPanelHook = boolFrom(raw, "includeTaskPanelHook");
	if (includeTaskPanelHook !== undefined) promptContext.includeTaskPanelHook = includeTaskPanelHook;
	const includeCavemanHook = boolFrom(raw, "includeCavemanHook");
	if (includeCavemanHook !== undefined) promptContext.includeCavemanHook = includeCavemanHook;

	return {
		...(boolFrom(raw, "enabled") !== undefined ? { enabled: boolFrom(raw, "enabled") } : {}),
		...(Object.keys(provider).length ? { provider } : {}),
		...(Object.keys(promptContext).length ? { promptContext } : {}),
	};
}

/**
 * A `claude-bridge.json` file. Legacy files nest provider options under
 * `provider` and prompt-context flags under `promptContext`; the manifest's flat
 * key shape is accepted too, so a file written either way resolves the same.
 * Nested wins when a file carries both shapes for one key.
 */
function legacyFileConfig(path: string): Partial<Config> {
	const raw = asRecord(tryParseJson(path)) ?? {};
	const flat = managerToConfig(raw);
	const provider = { ...flat.provider, ...asRecord(raw.provider) } as Config["provider"];
	const promptContext = { ...flat.promptContext, ...asRecord(raw.promptContext) } as Config["promptContext"];
	return {
		...(flat.enabled !== undefined ? { enabled: flat.enabled } : {}),
		...(Object.keys(provider ?? {}).length ? { provider } : {}),
		...(Object.keys(promptContext ?? {}).length ? { promptContext } : {}),
	};
}

interface LegacyLayer {
	path: string;
	config: Partial<Config>;
}

/** Legacy config layers, lowest precedence first. */
function legacyLayers(cwd: string): LegacyLayer[] {
	const globalPath = join(piUserDir(), "claude-bridge.json");
	const layers: LegacyLayer[] = [{ path: globalPath, config: legacyFileConfig(globalPath) }];
	if (isolatedFromEnv()) return layers;
	const projectSettings = projectSettingsPath(cwd);
	if (!projectSettingsTrusted(projectSettings)) return layers;
	const projectPath = join(dirname(projectSettings), "claude-bridge.json");
	return [...layers, { path: projectPath, config: legacyFileConfig(projectPath) }];
}

/** Later provider settings win key by key; `keepWarm` and `idleCompact` merge field by field, so one layer can change a single knob. */
function mergeProvider(base: Config["provider"] | undefined, next: Config["provider"] | undefined): Config["provider"] {
	const merged = { ...base, ...next };
	if (base?.keepWarm && next?.keepWarm) merged.keepWarm = { ...normalizeKeepWarm(base.keepWarm), ...normalizeKeepWarm(next.keepWarm) };
	if (base?.idleCompact && next?.idleCompact) merged.idleCompact = { ...normalizeIdleCompact(base.idleCompact), ...normalizeIdleCompact(next.idleCompact) };
	return merged;
}

function mergeLayers(layers: LegacyLayer[]): Partial<Config> {
	const merged: Partial<Config> = { provider: {}, promptContext: {} };
	for (const layer of layers) {
		if (layer.config.enabled !== undefined) merged.enabled = layer.config.enabled;
		merged.provider = mergeProvider(merged.provider, layer.config.provider);
		merged.promptContext = { ...merged.promptContext, ...layer.config.promptContext };
	}
	return merged;
}

export function loadConfig(cwd: string): Config {
	const legacy = mergeLayers(legacyLayers(cwd));
	const manager: Partial<Config> = isolatedFromEnv() ? {} : managerToConfig(readManagerConfig(cwd));
	const provider = normalizeProviderConfig(mergeProvider(legacy.provider, manager.provider));
	return {
		enabled: manager.enabled ?? legacy.enabled ?? true,
		provider,
		promptContext: { ...legacy.promptContext, ...manager.promptContext },
	};
}

const PROVIDER_KEYS = new Set([
	"appendSystemPrompt",
	"bareToolNames",
	"connectorWriteMode",
	"enableConnectors",
	"fastMode",
	"forceEffort",
	"modelEffortOverrides",
	"pathToClaudeCodeExecutable",
	"showNarration",
	"sideQuestionModel",
	"snapshotReuse",
	"strictMcpConfig",
	"summaryModelOverrides",
]);

const PROMPT_CONTEXT_KEYS = new Set([
	"includeAppendSystemPromptMd",
	"includeCavemanHook",
	"includeProjectAgentsHook",
	"includeTaskPanelHook",
]);

const KEEP_WARM_KEYS = new Set(["keepWarm.enabled", "keepWarm.afterMinutes", "keepWarm.minContextTokens", "keepWarm.maxWarms"]);
const IDLE_COMPACT_KEYS = new Set(["idleCompact.enabled", "idleCompact.idleMinutes", "idleCompact.minContextTokens", "idleCompact.models"]);

function configValueForKey(config: Partial<Config>, key: string): unknown {
	if (key === "enabled") return config.enabled;
	if (KEEP_WARM_KEYS.has(key)) return normalizeProviderConfig(config.provider)?.keepWarm?.[key.slice("keepWarm.".length) as keyof KeepWarmConfig];
	if (IDLE_COMPACT_KEYS.has(key)) return normalizeProviderConfig(config.provider)?.idleCompact?.[key.slice("idleCompact.".length) as keyof IdleCompactConfig];
	if (PROVIDER_KEYS.has(key)) return normalizeProviderConfig(config.provider)?.[key as keyof NonNullable<Config["provider"]>];
	if (PROMPT_CONTEXT_KEYS.has(key)) return config.promptContext?.[key as keyof NonNullable<Config["promptContext"]>];
	return undefined;
}

/** Home-relative when possible, because the point is telling a user what to edit. */
function displayPath(path: string): string {
	const home = homedir();
	return home && path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

export interface ExternalConfigResolution {
	explicit: boolean;
	value: unknown;
	source?: string;
}

/**
 * The effective value of a manifest key from the config channels the extension
 * manager does not own — the legacy `claude-bridge.json` files. Manager config
 * outranks these, so the manager consults this only when neither of its own
 * scopes holds the key.
 */
export function resolveExternalConfigValue(key: string, cwd: string): ExternalConfigResolution {
	const layers = legacyLayers(cwd);
	const merged = mergeLayers(layers);
	const value = configValueForKey(merged, key);
	if (value === undefined) return { explicit: false, value: undefined };
	const source = [...layers].reverse().find((layer) => configValueForKey(layer.config, key) !== undefined)?.path;
	return { explicit: true, value, ...(source ? { source: displayPath(source) } : {}) };
}

/**
 * Publish the resolver before any early return, so a bridge disabled by a
 * legacy file still explains itself in the settings editor.
 */
export function registerExternalConfigResolver(): void {
	const host = globalThis as unknown as Record<PropertyKey, unknown>;
	const existing = asRecord(host[EXTERNAL_CONFIG_RESOLVER_SYMBOL]);
	const registry = existing ?? {};
	if (!existing) host[EXTERNAL_CONFIG_RESOLVER_SYMBOL] = registry;
	registry[PACKAGE_ID] = (key: string, cwd: string) => resolveExternalConfigValue(key, cwd);
}
