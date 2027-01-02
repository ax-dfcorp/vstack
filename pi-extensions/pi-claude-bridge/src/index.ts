import { type AssistantMessage, type AssistantMessageEventStream, type Context, type Model, type SimpleStreamOptions, type Tool, type TranscriptContext } from "@earendil-works/pi-ai";
import * as piAi from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { createSdkMcpServer, query, type EffortLevel, type SDKMessage, type SDKUserMessage, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import type { ContentBlockParam } from "@anthropic-ai/sdk/resources";
import {
	LEGACY_PROVIDER_ID,
	PROVIDER_ID,
	isClaudeProvider,
} from "./convert.js";
import {
	deferredUserPromptText,
	deferredUserPromptToBlocks,
	deferredUserPromptToSdkInput,
	extractDeferredUserPrompt,
	trailingUserCount,
	extractUserPrompt,
	extractUserPromptBlocks,
} from "./user-prompt.js";
import { createQueryInputChannel, type QueryInputChannel } from "./input-channel.js";
import { buildModels, modelDisplayName } from "./models.js";
import { MCP_SERVER_NAME, extractMemoryBlock, extractSkillsBlock } from "./skills.js";
import { type ChildToolLister, waitForChildToolList } from "./live-tools.js";
import { buildToolGuidanceAppend } from "./tool-guidance.js";
import { sdkToolName, sessionToolNamingFor, toolNamingEnv, type ToolNaming } from "./tool-names.js";
import { extractAllToolResults as _extractAllToolResults, type McpResult } from "./extract-tool-results.js";
import { QueryContext, canInjectSteer, ctx, drainPendingToolCalls, failUndeliveredPendingToolCalls, isTurnContinuation, isUndeliverableToolCall, popContext, rootCtx, stackDepth, pushContext, toolCallDrainCause, undeliveredToolCallResult } from "./query-state.js";
import { teardownQuery } from "./query-teardown.js";
import { loadConfig, normalizeEffortLevel, recordProjectTrust, registerExternalConfigResolver, type Config, type SummaryModelOverride } from "./config.js";
import { hasClaudeCredentials } from "./auth-presence.js";
import { NATIVE_PROVIDER_UNSUPPORTED_MESSAGE, buildNativeProvider, supportsNativeProvider } from "./native-provider.js";
import { extractAgentsAppend, nativeInstructionSettings } from "./agents-md.js";
import { showNarrationEnabled } from "./narration.js";
import { findSnapshotReuse, snapshotReuseEnabled } from "./snapshot-reuse.js";
import { getProjectDir } from "cc-session-io";
import { buildPromptContextAppend } from "./prompt-context.js";
import { jsonSchemaToZodShape, validateAgainstShape } from "./typebox-to-zod.js";
import { readFileSync as nodeReadFileSync } from "node:fs";
import { resolveGetModels } from "./pi-ai-compat.js";
import { toLegacyContext } from "./transcript-context.js";
import { driveSummaryQuery, isOneShotSummaryRequest, isSelfContainedCompletion, streamOneShotSummary } from "./one-shot-summary.js";
import { CACHE_WARM_CUSTOM_TYPE, idleCompactRefusal, idleCompactSettings, mergeCacheActivity, readSessionCacheActivity, runCompaction, type CacheActivity, type CompactFailure } from "./idle-compact.js";
import { KEEP_WARM_MIN_CACHE_READ_SHARE, KEEP_WARM_PROMPT, KeepWarmScheduler, keepWarmSettings, type WarmUsage } from "./keep-warm.js";
import { buildCachedSummaryPrompt, cachedSummaryOptions, conversationDigestOf, cachedSummaryRefusal, describeBoundaryMessage, noteCompaction, summaryInstructions, takeCompactionNote, withFallback } from "./cached-summary.js";
import { SIDE_QUESTION_HOST_SYMBOL, askSideQuestion, clearSideQuestionBase, recordSideQuestionBase, sideQuestionBase, type ClaudeBridgeSideQuestionHostV1, type SideQuestionModel } from "./side-question.js";
import { listAccountConnectors, resolveClaudeOAuth } from "./connector-inventory.js";
// Re-exported from the extension entry point ON PURPOSE. Consuming apps
// regenerate their vendored package.json with a CLOSED exports map
// ({".": "./bundle/index.js"}), which makes Node reject BOTH a subpath import
// and a deep path into the package (ERR_PACKAGE_PATH_NOT_EXPORTED) — verified.
// So the ./connector-inventory entry point alone does not reach them. Naming
// these here puts them in bundle/index.js's own export list, which is the one
// path their existing manifest already allows, and incidentally keeps esbuild
// from tree-shaking helpers index.ts never calls itself.
export {
	connectorProxyUrl,
	connectorServerName,
	connectorServerNamespace,
	connectorsListUrl,
	credentialCandidatePaths,
	listAccountConnectors,
	resolveClaudeOAuth,
	type ClaudeOAuthCredentials,
	type ConnectorEntry,
	type ConnectorInventory,
} from "./connector-inventory.js";
export { connectorCachePath, connectorCacheScopeKey, readCachedConnectors, writeCachedConnectors } from "./connector-cache.js";
import { debug, diagDump, makeCliDebugOptions, moduleInstanceId } from "./debug.js";
import { preflightClaudeExecutable, resolveClaudeExecutable, spawnClaudeCodeWithDiagnostics } from "./claude-executable.js";
import { appendIntegrityEntry, argKeys, extensionApi, isCompactionRebuild, MODEL_SUBSTITUTION_RESTART_CAP, modelSubstitutionStreak, piUI, reportToolResultMismatch, safeNotify, safeToolCallSummary, scopeModelSubstitutionStreak, setExtensionApi, lastTopLevelRequest, setLastTopLevelRequest, setPiUI, setSessionToolNaming, setSharedSession, sessionToolNaming, sharedSession, type TopLevelRequest } from "./bridge-state.js";
import { connectorMcpServers, connectorQueryOptions, connectorWriteModeFor, connectorsEnabledFor, isChildExecutedTool } from "./connectors.js";
import { readCachedConnectors, writeCachedConnectors } from "./connector-cache.js";
import { cancelScheduledSessionPersistence, confirmAppendUpdate, piContextLength, readPersistedToolNaming, restoreSharedSessionFromPi, schedulePersistSharedSession, syncSharedSession, takePendingCleanStartAudit } from "./session-persistence.js";
import { STREAM_IDLE_BACKOFF_HINT_MS, activeStreamIdleWatchdogs, buildStreamIdleTimeoutErrorMessage, createStreamIdleWatchdog, formatDurationShort, streamIdleTimeoutMsFromEnv } from "./stream-idle-watchdog.js";
import { RATE_LIMIT_AUTO_RESUME_EVENT, RATE_LIMIT_TOKEN, attachAttemptFailure, attachedAttemptFailure, formatAllowedRateLimitWarning, formatAutoResumeAccountFailureMessage, formatAutoResumeRateLimitMessage, formatResetTimestamp, isUsageLimitMessage, modelFamilyFromLimitMessage, uniqueNonEmptyLines } from "./rate-limit.js";
import { mapToolArgs } from "./tool-mapping.js";
import { ensureTurnStarted, finalizeCurrentStream, finalizeToolUseTurnFromMcpInvocation, noteChildExecutedToolResults, noteModelSubstitution, processAssistantMessage, processStreamEvent, releaseHeldThinking, scheduleToolUseTurnEnd } from "./assistant-stream.js";
import {
	accountSessionScope,
	classifyClaudeFailure,
	CLAUDE_BRIDGE_ACCOUNT_HOST_SYMBOL,
	rateLimitResetFromInfo,
	rateLimitResetMs,
	rateLimitTypeFromInfo,
	resolveClaudeAccountRouter,
	RetryEventBuffer,
	subscriberProfileEnv,
	type ClaudeAccountFailureKind,
	type ClaudeAccountRoute,
	type ClaudeAccountRouterV1,
	type ClaudeBridgeAccountHostV1,
} from "./account-router.js";

// Re-exports: the module decomposition must not change the bundle entry's
// public surface — unit tests and downstream consumers import these from
// bundle/index.js.
export { classifyClaudeExecutableBytes, preflightClaudeExecutable, resolveClaudeExecutable, spawnClaudeCodeWithDiagnostics, wrapClaudeSpawnErrorForSdk, type ClaudeExecutableFileType, type ClaudeExecutablePreflightResult } from "./claude-executable.js";
export { __testGetBridgeIntegrityState, __testSetBridgeIntegrityState, INTEGRITY_CUSTOM_TYPE, appendIntegrityEntry, reportToolResultMismatch, setSessionToolNaming } from "./bridge-state.js";
export { CONNECTOR_CALL_CUSTOM_TYPE, connectorResultByteSize, flushConnectorCallAudit, recordConnectorCallResult, setConnectorCallAuditSink, type ConnectorCallAuditData, type ConnectorCallAuditSink, type ConnectorCallOutcome } from "./connector-audit.js";
export { CLAUDE_AI_CONNECTOR_TOOL_PATTERNS, connectorMcpServers, connectorDeclarationsDisabled, CLAUDE_BRIDGE_TOOL_ISOLATION, CONNECTOR_DISCOVERY_TOOLS, CONNECTOR_WRITE_TOOLS, DISALLOWED_BUILTIN_TOOLS, connectorQueryOptions, connectorWriteDenyHook, connectorWriteModeFor, connectorWriteModeFromEnv, connectorsEnabledFor, connectorsEnabledFromEnv, isChildExecutedTool, isConnectorWriteTool, toolIsolationForQuery } from "./connectors.js";
export { cancelScheduledSessionPersistence, restoreSharedSessionFromPi, shouldRestorePersistedBridgeEntry } from "./session-persistence.js";
export { NATIVE_PROVIDER_UNSUPPORTED_MESSAGE, buildNativeProvider, claudeAuthSourceLabel, supportsNativeProvider } from "./native-provider.js";
export { DEFAULT_STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_BACKOFF_HINT_MS, STREAM_IDLE_TIMEOUT_ENV, buildStreamIdleTimeoutErrorMessage, createStreamIdleWatchdog, streamIdleTimeoutMsFromEnv, type StreamIdleTimeoutInfo, type StreamIdleWatchdog, type StreamIdleWatchdogState } from "./stream-idle-watchdog.js";
export { ALLOWED_RATE_LIMIT_WARNING_UTILIZATION_THRESHOLD, formatAllowedRateLimitWarning, formatResetTimestamp, isUsageLimitMessage, normalizeRateLimitUtilization, resetTimestampMs, uniqueNonEmptyLines } from "./rate-limit.js";
export { setHostPi, type HostPi } from "./host-pi.js";
export { mapToolName } from "./tool-mapping.js";
export { cancelScheduledToolUseEnd, endToolUseTurn, finalizeToolUseTurnFromMcpInvocation, noteChildExecutedToolResults, processAssistantMessage, processStreamEvent, reapStaleQueuedResults, scheduleToolUseTurnEnd } from "./assistant-stream.js";
export {
	classifyClaudeFailure,
	commitsVisibleOutput,
	rateLimitResetFromInfo,
	rateLimitResetMs,
	rateLimitTypeFromInfo,
	RetryEventBuffer,
	subscriberProfileEnv,
} from "./account-router.js";

// Compat (#2): use factory if available (pi-ai ≥0.66), else fall back to constructor (gsd-pi etc.)
const _piAi = piAi as any;
const getModels = await resolveGetModels(_piAi) as (provider: string) => Array<Model<any>>;
const newAssistantMessageEventStream: () => AssistantMessageEventStream =
	typeof _piAi.createAssistantMessageEventStream === "function"
		? _piAi.createAssistantMessageEventStream
		: () => new _piAi.AssistantMessageEventStream();

// --- Constants ---

// Two process-global tokens govern provider registration across module reloads.
// Extensions like pi-subagents spawn a subagent that loads THIS module again as
// a fresh (non-primary) instance. Two failure modes must be prevented:
//   (1) a subagent's registerProvider() overwriting the parent's `streamSimple`
//       in the shared ModelRegistry — the parent would then deliver tool results
//       through the subagent's empty-state streamSimple and break tool pairing;
//   (2) a subagent STEALING registration ownership: if the parent loaded
//       uncredentialed and the user logged in mid-session, a later subagent load
//       would see credentialed + no-owner and claim ownership + register ITS
//       streamSimple, split-braining the shared session/ctx.
//
// PRIMARY_INSTANCE_KEY — claimed UNCONDITIONALLY (regardless of credentials) by
// the first-loaded module instance. ONLY the primary instance may ever
// register, unregister, or claim the stream guard. Non-primary instances
// (subagents) always no-op. This is the authority token; it closes (2).
//
// ACTIVE_STREAM_SIMPLE_KEY — holds the registered instance's `streamSimple`.
// Only the primary claims it, and only while a registration is live. It doubles
// as the "already registered" flag (guard === our streamSimple) and the routing
// target for reentrant subagent calls; it closes (1).
//
// Both are released on session_shutdown (incl. /reload) by releaseProviderTokens
// so the next module load starts clean. See applyProviderRegistration for the
// native (pi >=0.81) upsert flow.
const PRIMARY_INSTANCE_KEY = Symbol.for("claude-bridge:primaryInstance");
const ACTIVE_STREAM_SIMPLE_KEY = Symbol.for("claude-bridge:activeStreamSimple");
const COMMANDS_REGISTERED_KEY = Symbol.for("claude-bridge:commandsRegistered");
const ROTATION_STATE_KEY = Symbol("claude-bridge:rotationState");

/** Prompt that restarts sampling when pi re-enters the provider to continue an
 *  interrupted turn (post-compaction / post-retry). The tool results it refers
 *  to are the real ones, imported into the rebuilt session just above it. */
export const CONTINUATION_PROMPT =
	"Continue the task from where it was interrupted, using the tool results above. Do not restart work that is already complete.";

interface RotationRequestState {
	excludedProfileIds: Set<string>;
	attempts: number;
	contextRebuildAttempted: boolean;
}

/** Bind the session to the next available managed account before a
 *  post-output rate limit is surfaced, so the Pi auto-retry that the surfaced
 *  message triggers re-enters the provider already pointed at that account.
 *  Returns undefined when no other account can take the turn, in which case the
 *  failure must stay terminal so Pi does not retry into the same wall. */
function reserveAutoResumeAccount(
	router: ClaudeAccountRouterV1,
	account: ClaudeAccountRoute,
	modelId: string,
	sessionId: string | undefined,
): ClaudeAccountRoute | undefined {
	try {
		const next = router.acquire({
			modelId,
			sessionId,
			excludedProfileIds: [account.profileId],
			forceRerank: true,
			reason: "auto-resume",
		});
		if (next.profileId === account.profileId) return undefined;
		return next;
	} catch (error) {
		debug(`provider: no account available for auto-resume after ${account.label}:`, error instanceof Error ? error.message : String(error));
		return undefined;
	}
}

type BridgeStreamOptions = SimpleStreamOptions & {
	[ROTATION_STATE_KEY]?: RotationRequestState;
};

// MODELS is buildModels(getModels("anthropic")) — projection kept in models.js.
const MODELS = buildModels(getModels("anthropic"));

type SdkQueryFactory = typeof query;
let sdkQueryFactory: SdkQueryFactory = query;

/** Test seam for exercising the real bridge retry/session orchestration without
 *  spending Claude usage. Production never calls this. */
// System prompt of the last genuine top-level Pi turn: the reference that tells
// a between-turns extension completion (custom prompt, one user message) apart
// from a fresh session's first prompt. See isSelfContainedCompletion.
let lastTopLevelTurnSystemPrompt: string | undefined;

export function __testResetTurnSystemPrompt(): void {
	lastTopLevelTurnSystemPrompt = undefined;
}

export function __testSetSdkQueryFactory(factory?: SdkQueryFactory): void {
	sdkQueryFactory = factory ?? query;
}

function emitRateLimitEvent(payload: Record<string, unknown>): void {
	try {
		extensionApi?.events?.emit?.(RATE_LIMIT_AUTO_RESUME_EVENT, payload);
	} catch {
		// Cross-extension broker is best-effort only.
	}
}

// The fastMode setting silently no-ops when Claude Code declines fast mode.
// Surface the typed fast_mode_disabled_reason (SDK 0.3.219+) once per distinct
// reason so an enabled-but-inert setting explains itself instead of looking
// broken. Module-level dedup: the same reason repeats on every init message.
let lastFastModeDisabledNoticeReason: string | null = null;

const FAST_MODE_DISABLED_REASON_TEXT: Record<string, string> = {
	disabled_by_env: "disabled by an environment variable",
	extra_usage_disabled: "extra usage is disabled for this account",
	free: "not available on the free plan",
	model_not_allowed: "not available for this model",
	network_error: "the eligibility check hit a network error",
	not_first_party: "not available for this account type",
	preference: "disabled by a Claude Code preference",
	sdk_opt_in_required: "the SDK opt-in is missing",
	unknown: "unavailable for an unknown reason",
};

function noteFastModeDisabledReason(message: unknown, bridgeConfig: Config): void {
	if (bridgeConfig.provider?.fastMode !== true) return;
	const reason = (message as { fast_mode_disabled_reason?: unknown }).fast_mode_disabled_reason;
	// "pending" means the CLI is still deciding — not a verdict worth announcing.
	if (typeof reason !== "string" || reason === "pending") return;
	if (reason === lastFastModeDisabledNoticeReason) return;
	lastFastModeDisabledNoticeReason = reason;
	const text = FAST_MODE_DISABLED_REASON_TEXT[reason] ?? `unavailable (${reason})`;
	safeNotify(`Pi Claude: fast mode is enabled in settings but Claude Code declined it — ${text}.`, "warning");
}

async function probeClaudeAccountProfile(input: {
	profile: ClaudeAccountRoute;
	cwd: string;
	signal?: AbortSignal;
}): Promise<{
	identity?: { email?: string; organization?: string; subscriptionType?: string; authMethod?: string };
	usage?: unknown;
}> {
	const config = loadConfig(input.cwd);
	const claudeExecutable = resolveClaudeExecutable(config.provider?.pathToClaudeCodeExecutable);
	if (claudeExecutable) preflightClaudeExecutable(claudeExecutable, input.cwd);
	const probe = sdkQueryFactory({
		prompt: "/usage",
		options: {
			cwd: input.cwd,
			env: {
				...subscriberProfileEnv(input.profile),
				ENABLE_CLAUDEAI_MCP_SERVERS: "0",
				DISABLE_AUTO_COMPACT: "1",
			},
			maxTurns: 1,
			permissionMode: "bypassPermissions",
			...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
			spawnClaudeCodeProcess: spawnClaudeCodeWithDiagnostics,
			...makeCliDebugOptions("account-probe"),
		},
	});
	const onAbort = () => {
		void probe.interrupt().catch(() => {});
		try { probe.close(); } catch {}
	};
	if (input.signal?.aborted) onAbort();
	else input.signal?.addEventListener("abort", onAbort, { once: true });
	let controls: Promise<{
		identity?: { email?: string; organization?: string; subscriptionType?: string; authMethod?: string };
		usage?: unknown;
	}> | undefined;
	try {
		for await (const message of probe) {
			if (message.type === "system" && (message as any).subtype === "init" && !controls) {
				controls = Promise.allSettled([
					probe.accountInfo(),
					probe.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(),
				]).then(([identityResult, usageResult]) => ({
					...(identityResult.status === "fulfilled" ? { identity: {
						email: identityResult.value.email,
						organization: identityResult.value.organization,
						subscriptionType: identityResult.value.subscriptionType,
					} } : {}),
					...(usageResult.status === "fulfilled" ? { usage: usageResult.value } : {}),
				}));
			}
		}
		return controls ? await controls : {};
	} finally {
		input.signal?.removeEventListener("abort", onAbort);
		probe.close();
	}
}

const BRIDGE_ACCOUNT_HOST: ClaudeBridgeAccountHostV1 = {
	version: 1,
	probeProfile: probeClaudeAccountProfile,
};

// Pi doesn't pass tool results directly — it appends them to the context and calls
// the provider again. Thin wrapper over extract-tool-results.js that adds per-turn
// debug logging at the extraction boundary.
const SIDE_QUESTION_HOST: ClaudeBridgeSideQuestionHostV1 = {
	version: 1,
	ask: (input) => askSideQuestion(input, {
		liveQuery: () => {
			const root = rootCtx();
			return root.activeQuery && !root.abortRequested ? root.activeQuery : null;
		},
		session: () => sharedSession,
		base: sideQuestionBase,
		queryFactory: (params) => sdkQueryFactory(params as Parameters<typeof query>[0]),
		sideQuestionModel: (cwd) => resolveSideQuestionModel(loadConfig(cwd).provider),
	}),
};

/** provider.sideQuestionModel, when it names a bridge model. */
function resolveSideQuestionModel(providerConfig: Config["provider"] | undefined): SideQuestionModel | null {
	const configured = providerConfig?.sideQuestionModel;
	if (!configured) return null;
	const id = normalizeEffortOverrideModelKey(configured.model);
	const entry = MODELS.find((candidate) => candidate.id === id);
	if (!entry) {
		debug(`side-question: ${configured.model} is not a bridge model; the session model answers`);
		return null;
	}
	return { model: entry.id, ...(configured.effort ? { effort: configured.effort as EffortLevel } : {}) };
}

function extractAllToolResults(context: Context): McpResult[] {
	const { results, stopIdx } = _extractAllToolResults(context.messages as unknown as Array<{ role: string; [key: string]: unknown }>);
	debug(`extractAllToolResults: ${results.length} results from ${context.messages.length} msgs, stopped at index ${stopIdx}`);
	debug(`extractAllToolResults: all msg roles:`, context.messages.map((m, i) => `[${i}]${m.role}`).join(" "));
	for (let r = 0; r < results.length; r++) {
		debug(`extractAllToolResults: result[${r}] id=${results[r].toolCallId}${results[r].isError ? " ERROR" : ""} preview:`, JSON.stringify(results[r].content).slice(0, 150));
	}
	return results;
}


// --- Provider helpers: tool resolution ---

// --- Provider helpers: tool bridge ---

// --- Query state ---
// QueryContext + context stack live in query-state.js so tests can import
// them without activating the extension. `ctx()`, `pushContext()`, `popContext()`
// are imported at the top of this file.

// Tool declarations are the FIRST block of the API request, ahead of the system
// prompt and the conversation, so any change to any tool's description
// invalidates the prompt cache for the entire request. pi-mcp-adapter
// re-registers its `mcp` gateway tool whenever a server connects or its tool
// count changes ("paseo (61 tools)", "configured but not connected", ...), and
// direct MCP tools re-register when their metadata refreshes. Each such
// re-registration cost a full re-write of a 100-500k conversation on the next
// turn (six same-account `cacheRead=0` turn starts within minutes of the
// previous turn, 2026-09-17..18, ~1.8M tokens). The status text is advisory
// only (`mcp({})` reports live status), so within one pi session the
// description a tool was FIRST declared with is kept for as long as its
// parameter schema is unchanged. A schema change is a real redefinition and
// takes the miss; a new or removed tool necessarily does too.
const pinnedToolDescriptions = new Map<string, { schema: string; description: string }>();

export function resetPinnedToolDescriptions(): void {
	pinnedToolDescriptions.clear();
}

function pinToolDescription(tool: Tool): Tool {
	const schema = JSON.stringify(tool.parameters ?? null);
	const pinned = pinnedToolDescriptions.get(tool.name);
	if (pinned && pinned.schema === schema) {
		if (pinned.description === tool.description) return tool;
		debug(`resolveMcpTools: keeping the first-declared description of ${tool.name} (schema unchanged) to preserve the prompt cache`);
		return { ...tool, description: pinned.description } as Tool;
	}
	pinnedToolDescriptions.set(tool.name, { schema, description: tool.description });
	return tool;
}

export function resolveMcpTools(context: Context, excludeToolName?: string, naming: ToolNaming = "prefixed"): {
	mcpTools: Tool[];
	customToolNameToSdk: Map<string, string>;
	customToolNameToPi: Map<string, string>;
} {
	const mcpTools: Tool[] = [];
	const customToolNameToSdk = new Map<string, string>();
	const customToolNameToPi = new Map<string, string>();

	if (!context.tools) return { mcpTools, customToolNameToSdk, customToolNameToPi };

	for (const rawTool of context.tools) {
		if (rawTool.name === excludeToolName) continue;
		const tool = pinToolDescription(rawTool);
		// Never re-offer a tool the child owns natively. The claude.ai connector
		// namespace belongs to the child's own MCP servers, so a Pi tool sitting
		// on it would be advertised a SECOND time under our prefix — two names
		// for one capability, and the model picking the wrong one gets a real
		// `Tool ... not found` from the dispatcher (memsira#320). It would also
		// be uncallable in any case: a `tool_use` under that namespace is treated
		// as child-executed and never handed to Pi (isChildExecutedTool), so
		// filtering here is what makes the two halves agree end to end.
		if (isChildExecutedTool(tool.name)) {
			debug(`resolveMcpTools: not re-offering child-native tool ${tool.name}`);
			continue;
		}
		const sdkName = sdkToolName(tool.name, naming);
		mcpTools.push(tool);
		// Case-insensitive aliases mean two tools differing only by case would
		// silently overwrite each other's mapping — surface it if it ever happens.
		const lowerName = tool.name.toLowerCase();
		const collision = customToolNameToSdk.get(lowerName);
		if (collision !== undefined && collision !== sdkName) {
			debug(`WARNING: resolveMcpTools lowercase alias collision: ${tool.name} overwrites mapping previously held by ${collision}`);
		}
		customToolNameToSdk.set(tool.name, sdkName);
		customToolNameToSdk.set(lowerName, sdkName);
		customToolNameToPi.set(sdkName, tool.name);
		customToolNameToPi.set(sdkName.toLowerCase(), tool.name);
	}

	return { mcpTools, customToolNameToSdk, customToolNameToPi };
}

// finalizeToolUseTurnFromMcpInvocation moved to assistant-stream.ts: it is now
// the grace-timer ACTION armed by scheduleToolUseTurnEnd rather than an
// immediate end. The CLI invokes MCP handlers before message_delta arrives on
// every tool-use turn, and message_delta is what carries the real output-token
// count — ending the pi stream at handler invocation is what froze pi's
// per-turn output figures at the message_start placeholders (1–7 tokens).

// Creates an MCP server that bridges pi tools to the SDK. Each tool handler
// blocks on a Promise until pi delivers the tool result via streamSimple.
// Handlers claim their tool_call id by matching the actual MCP call
// (tool name + arguments) against the recorded tool_use blocks, waiting for the
// records to finalize when several same-name calls are in flight (see
// claimToolCallWhenSettled), then results are matched by ID. Handlers close
// over the captured `queryCtx`, ensuring they operate on the correct query's
// state even across pushContext/popContext calls.
function buildMcpServers(
	tools: Tool[],
	queryCtx: QueryContext,
	toolNameToPi: Map<string, string> = new Map(),
	naming: ToolNaming = "prefixed",
): Record<string, ReturnType<typeof createSdkMcpServer>> | undefined {
	queryCtx.liveMcpServer = null;
	queryCtx.toolListReady = null;
	queryCtx.toolNaming = naming;
	if (!tools.length) return undefined;
	const server = createSdkMcpServer({ name: MCP_SERVER_NAME, version: "1.0.0", tools: tools.map((tool) => mcpToolDefinition(tool, queryCtx)) });
	queryCtx.liveMcpServer = { server, toolNames: new Set(tools.map((tool) => tool.name)), tools, toolNameToPi };
	return { [MCP_SERVER_NAME]: server };
}

/**
 * Register the Pi tools that became active since this query started (a loader
 * tool called `pi.setActiveTools`) on the query's live MCP server, so the model
 * can call them in this same turn (live-tools.ts). Sets `toolListReady`, which
 * holds this delivery's results until the child lists the new tools.
 */
function registerActivatedTools(context: Context, queryCtx: QueryContext): void {
	const live = queryCtx.liveMcpServer;
	if (!live || !context.tools?.length) return;
	const { mcpTools, customToolNameToPi } = resolveMcpTools(context, undefined, queryCtx.toolNaming);
	const added = mcpTools.filter((tool) => !live.toolNames.has(tool.name));
	if (added.length === 0) return;
	for (const tool of added) {
		const definition = mcpToolDefinition(tool, queryCtx);
		live.server.instance.registerTool(definition.name, { description: definition.description, inputSchema: definition.inputSchema }, definition.handler);
		live.toolNames.add(tool.name);
		live.tools.push(tool);
	}
	for (const [sdkName, piName] of customToolNameToPi) {
		if (live.toolNames.has(piName) && !live.toolNameToPi.has(sdkName)) live.toolNameToPi.set(sdkName, piName);
	}
	const piNames = added.map((tool) => tool.name);
	const sdkNames = piNames.map((name) => sdkToolName(name, queryCtx.toolNaming));
	debug(`provider: registered ${piNames.length} tool(s) Pi activated during the query: ${piNames.join(", ")}`);
	const query = queryCtx.activeQuery as Partial<ChildToolLister> | null;
	if (!query || typeof query.mcpServerStatus !== "function") return;
	const ready = waitForChildToolList(query as ChildToolLister, MCP_SERVER_NAME, piNames, sdkNames).then((result) => {
		debug(`provider: child tool list after live registration: ${result.outcome} in ${result.elapsedMs}ms (${result.polls} polls)${result.error ? `: ${result.error}` : ""}`);
		if (result.outcome !== "listed") diagDump("live_tool_list_unconfirmed", { toolNames: piNames, ...result });
		if (queryCtx.toolListReady === ready) queryCtx.toolListReady = null;
	});
	queryCtx.toolListReady = ready;
}

/** Release one tool result to its waiting handler, after a pending tool-list refresh. */
function releaseToolResult(queryCtx: QueryContext, release: () => void): void {
	const ready = queryCtx.toolListReady;
	if (ready) void ready.then(release);
	else release();
}

function mcpToolDefinition(tool: Tool, queryCtx: QueryContext) {
	const inputSchema = jsonSchemaToZodShape(tool.parameters);
	// The handler receives the SDK's schema-validated copy of the input; the
	// record holds the raw streamed one. Compare them in the handler's form.
	const normalizeRecorded = (recorded: Record<string, unknown>) => {
		const validated = validateAgainstShape(inputSchema, recorded);
		return validated ? mapToolArgs(tool.name, validated) : undefined;
	};
	return {
		name: tool.name,
		description: tool.description,
		inputSchema,
		handler: async (args?: Record<string, unknown>) => {
			const mappedArgs = mapToolArgs(tool.name, args);
			const claim = await queryCtx.claimToolCallWhenSettled(tool.name, mappedArgs, { normalizeRecorded });
			const toolCallId = claim.toolCallId;
			if (!toolCallId) {
				debug(`WARNING: mcp handler ${tool.name} has no toolCallId (available=${claim.available})`);
				diagDump("tool_handler_unmatched", {
					toolName: tool.name,
					argKeys: argKeys(mappedArgs),
					available: claim.available,
					turnToolCallIds: queryCtx.turnToolCallIds,
					turnToolCalls: safeToolCallSummary(queryCtx.turnToolCalls),
				});
				appendIntegrityEntry("tool_handler_unmatched", {
					toolName: tool.name,
					argKeys: argKeys(mappedArgs),
					available: claim.available,
					turnToolCallIds: queryCtx.turnToolCallIds,
				});
				return { content: [{ type: "text", text: `Claude bridge internal error: no matching tool_call id for ${tool.name}` }], isError: true } satisfies McpResult;
			}
			// Reaching this handler proves the SDK accepted the complete input against
			// the tool schema. Preserve it as the authoritative recovery copy before
			// any timer can finalize a still-open streamed block.
			queryCtx.recordAuthoritativeToolCallArgs(toolCallId, mappedArgs);
			if (claim.argsMismatch) {
				// Claimed anyway (sole same-name candidate) — record the divergence so
				// a schema/validator drift stays visible without stranding the call.
				debug(`mcp handler: ${tool.name} [${toolCallId}] claimed sole same-name call despite args mismatch`);
				diagDump("tool_claim_args_mismatch", {
					toolName: tool.name,
					toolCallId,
					handlerArgKeys: argKeys(mappedArgs),
					recordedArgKeys: claim.recordedArgKeys ?? [],
				});
			} else if (claim.match !== "tool-args" || claim.ambiguous || claim.waited) {
				debug(`mcp handler: ${tool.name} [${toolCallId}] claimed by ${claim.match}${claim.ambiguous ? " (ambiguous)" : ""}${claim.waited ? " after waiting for records to finalize" : ""}`);
			}
			if (toolCallId && queryCtx.pendingResults.has(toolCallId)) {
				if (queryCtx.toolListReady) await queryCtx.toolListReady;
				const result = queryCtx.pendingResults.get(toolCallId)!;
				queryCtx.pendingResults.delete(toolCallId);
				queryCtx.markToolResultResolved(toolCallId);
				debug(`mcp handler: ${tool.name} [${toolCallId}] → resolved from queue (${queryCtx.pendingResults.size} remaining)`);
				return result;
			}
			if (isUndeliverableToolCall(queryCtx, toolCallId)) {
				// The pi turn this call belonged to already ended without it (a later
				// parallel block cut off by a forced turn end). Pi will never execute
				// it, so waiting here would block the child until a manual abort.
				debug(`mcp handler: ${tool.name} [${toolCallId}] → undeliverable: pi turn ended without this call; failing fast`);
				diagDump("undelivered_tool_call_failed_fast", { toolName: tool.name, toolCallId, site: "handler" });
				appendIntegrityEntry("undelivered_tool_call_failed_fast", { count: 1, toolNames: [tool.name], site: "handler" });
				queryCtx.markToolResultResolved(toolCallId);
				return undeliveredToolCallResult(tool.name);
			}
			debug(`mcp handler: ${tool.name} [${toolCallId}] → waiting`);
			// Don't end the pi turn here — message_delta (real output tokens) and
			// message_stop are normally milliseconds behind this invocation. Arm the
			// grace timer instead; it force-finalizes only if they never arrive.
			scheduleToolUseTurnEnd(
				queryCtx,
				() => finalizeToolUseTurnFromMcpInvocation(queryCtx, toolCallId, tool.name, mappedArgs),
				`mcp-invocation:${tool.name}`,
			);
			return new Promise<McpResult>((resolve) => {
				queryCtx.pendingToolCalls.set(toolCallId, {
					toolName: tool.name,
					resolve: (result) => {
						queryCtx.markToolResultResolved(toolCallId);
						resolve(result);
					},
				});
			});
		},
	};
}

// --- Effort level mapping ---
// Pi reasoning levels → CC SDK effort levels

const REASONING_TO_EFFORT: Record<string, EffortLevel> = {
	minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "max", max: "max",
};

function normalizeEffortOverrideModelKey(value: string): string {
	const key = value.trim().toLowerCase();
	for (const providerId of [PROVIDER_ID, LEGACY_PROVIDER_ID]) {
		if (key.startsWith(`${providerId}/`)) {
			return key.slice(providerId.length + 1);
		}
	}
	return key;
}

export function resolveConfiguredEffort(
	modelId: string,
	reasoningEffort: EffortLevel | undefined,
	providerConfig?: Config["provider"],
): EffortLevel | undefined {
	const target = normalizeEffortOverrideModelKey(modelId);
	for (const [key, rawEffort] of Object.entries(providerConfig?.modelEffortOverrides ?? {})) {
		const normalizedKey = normalizeEffortOverrideModelKey(key);
		if (normalizedKey !== "*" && normalizedKey !== target) continue;
		const effort = normalizeEffortLevel(rawEffort) as EffortLevel | undefined;
		if (effort) return effort;
	}
	return (normalizeEffortLevel(providerConfig?.forceEffort) as EffortLevel | undefined) ?? reasoningEffort;
}

/** The effort a request on this model runs at: Pi's reasoning level mapped to a
 *  Claude effort, then the configured overrides. */
function resolveRequestEffort(model: Model<any>, reasoning: string | undefined, providerConfig?: Config["provider"]): EffortLevel | undefined {
	// Prefer the model's own thinkingLevelMap when present (pi-ai 0.72+ ships
	// per-model overrides — e.g. opus-4-7 wants xhigh→xhigh, not xhigh→max).
	// Fall back to our generic table for older pi-ai or unmapped levels.
	const requestedEffort = reasoning
		? ((model as any).thinkingLevelMap?.[reasoning] as EffortLevel | undefined)
			?? REASONING_TO_EFFORT[reasoning]
		: undefined;
	return resolveConfiguredEffort(model.id, requestedEffort, providerConfig);
}

function effortExtraArgs(effort: EffortLevel | undefined): Record<string, string | null> {
	const extraArgs: Record<string, string | null> = {};
	// Opus 4.7 defaults thinking.display to "omitted" (empty thinking text in stream).
	// Force summarized so thinking_delta events arrive. See anthropics/claude-agent-sdk-python#830.
	// Deliberately the raw flag, NOT the typed `thinking` option: every non-disabled
	// ThinkingConfig also emits `--thinking adaptive` or `--max-thinking-tokens`
	// (verified in sdk.mjs flag mapping), so the typed form cannot set display
	// without overriding the model's thinking mode alongside our `--effort`.
	if (effort) extraArgs["thinking-display"] = "summarized";
	return extraArgs;
}

// Suppress claude.ai cloud MCP servers (Figma/Canva/etc. auto-discovered via OAuth
// when the user is logged into Anthropic). These are a separate code path from
// filesystem MCP and are NOT blocked by --strict-mcp-config or settingSources=undefined.
// The native CC binary gates them on env var ENABLE_CLAUDEAI_MCP_SERVERS: setting it
// to "0"/"false"/"no"/"off" makes the loader return early before any cloud fetch.
// DISABLE_AUTO_COMPACT=1: pi owns context-management and propagates its own
// /compact via session_compact (see handler in default export). Letting CC
// also autocompact would double-flush the prompt cache and races pi's
// threshold with CC's, including CC's anti-thrashing guard (issue #8).
// Manual /compact in CC still works (we never invoke it).
// When connectors are enabled, allow claude.ai cloud MCP servers so the
// authenticated account's Gmail/Calendar/Drive tools load. Default stays "0".
function buildChildEnv(account: ClaudeAccountRoute | undefined, enableCloudMcp: boolean, naming: ToolNaming = "prefixed"): Record<string, string | undefined> {
	return {
		...(account ? subscriberProfileEnv(account) : process.env),
		// The names Pi's tools are offered under (tool-names.ts).
		...toolNamingEnv(naming),
		ENABLE_CLAUDEAI_MCP_SERVERS: enableCloudMcp ? "1" : "0",
		DISABLE_AUTO_COMPACT: "1",
		// Static system prompt ("carved slate"). Without it the CLI renders the
		// claude_code preset fresh on every launch, including the git status
		// snapshot, and ignores `systemPrompt.snapshot` (the recorder is gated on
		// this flag; CLI 2.1.258 defaults it off via a server-side flag). Every pi
		// turn is a fresh launch, so in a repository where files change between
		// turns the system prompt differed on most resumes and the API re-wrote
		// the whole conversation behind the ~15k static prefix. Verified
		// 2026-09-16: with the flag off, touching one untracked file between
		// turns cost a 199k-token cache rewrite; with it on the same turn is a
		// full cache hit. Environment changes are then delivered to the model as
		// an appended "# Environment update" message instead.
		CLAUDE_CODE_CARVED_SLATE: "1",
	};
}

/** Undefined when a Claude account is available. Otherwise re-upserts provider
 *  availability (so pi hides the models) and returns the actionable message. */
function missingClaudeAccountMessage(): string | undefined {
	if (hasClaudeCredentials() || resolveClaudeAccountRouter()) return undefined;
	try { applyProviderRegistration("pre-spawn"); } catch { /* best effort */ }
	return "Claude account not connected — connect an account (or run `claude login`) and retry.";
}

type AccountAcquisition =
	| { status: "acquired"; account: ClaudeAccountRoute }
	| { status: "unavailable"; message: string; resetAtMs: number; rateLimitType: unknown };

/** Ask the companion router for this request's account. A refusal that names a
 *  reset time is broadcast as a rate-limit event for pi-qol's auto-resume. */
function acquireRequestAccount(
	router: ClaudeAccountRouterV1,
	model: Model<any>,
	sessionId: string | undefined,
	excludedProfileIds: string[],
): AccountAcquisition {
	try {
		const accountFailover = excludedProfileIds.length > 0;
		const account = router.acquire({
			modelId: model.id,
			sessionId,
			excludedProfileIds,
			forceRerank: accountFailover,
			reason: accountFailover ? "automatic-failover" : undefined,
		});
		return { status: "acquired", account };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const resetAtMs = Number((error as { resetAtMs?: unknown })?.resetAtMs);
		const rateLimitType = (error as { rateLimitType?: unknown })?.rateLimitType;
		if (Number.isFinite(resetAtMs)) {
			emitRateLimitEvent({
				model: model.id,
				provider: model.provider,
				rateLimitType: rateLimitType ?? "all_accounts",
				reason: message,
				resetAt: new Date(resetAtMs).toISOString(),
				resetAtMs,
				source: "claude-bridge",
				status: "rejected",
			});
		}
		return { status: "unavailable", message, resetAtMs, rateLimitType };
	}
}

// --- Provider: streaming function ---
//
// Push-based streaming with MCP tool bridge:
// 1. streamSimple starts a query() and kicks off consumeQuery() in background
// 2. consumeQuery() iterates the SDK generator, pushing events to currentPiStream
// 3. On tool_use: ends the current pi stream, nulls it out. The MCP handler
//    blocks the generator naturally — no events arrive until resolved.
// 4. Pi executes the tool, calls streamSimple again. We swap in the new stream,
//    resolve the MCP handler, and the generator unblocks — events flow to new stream.
//
// Note: resetTurnState clears turnSawStreamEvent while the generator may still
// have queued messages from the previous turn. This is safe because step 3 nulls
// currentPiStream, so any leftover messages hit the `!ctx().currentPiStream` guard
// in consumeQuery and are skipped before resetTurnState runs.

/** Background consumer: iterates the SDK generator, pushing events to currentPiStream.
 *  Runs until the query ends. Per turn, the SDK yields stream_events (deltas), then
 *  an assistant message (completed blocks). On tool_use, the stream is ended by
 *  whichever path handles it first (processStreamEvent or processAssistantMessage),
 *  and the MCP handler blocks the generator until pi delivers the tool result. */
interface ClaudeAttemptFailure {
	kind?: ClaudeAccountFailureKind;
	message: string;
	rateLimitInfo?: Record<string, unknown>;
}

function isClaudeContextLengthFailure(message: string): boolean {
	return /\bprompt is too long\b|\binput (?:is |was )?too long\b|\bcontext(?: window)? (?:is |was )?(?:too long|exceeded|overflow)|\bexceeds? (?:the )?context window\b/i.test(message);
}

interface ConsumeQueryResult {
	capturedSessionId?: string;
	failure?: ClaudeAttemptFailure;
}

/** Transport keepalive pings prove the socket is alive, not that the model is
 * making progress. They must not postpone the content-progress watchdog. */
export function isSdkProgressMessage(message: SDKMessage): boolean {
	return !(message.type === "stream_event" && (message as any).event?.type === "ping");
}

async function consumeQuery(
	sdkQuery: ReturnType<typeof query>,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	bridgeConfig: Config,
	wasAborted: () => boolean,
	account?: ClaudeAccountRoute,
	router?: ClaudeAccountRouterV1,
	/** The query's open input channel, when it has one. Closing it at `result`
	 *  is what lets the SDK stream end: with input held open for live steering
	 *  the CLI keeps stdin alive past the turn, so nothing else terminates the
	 *  for-await below. Continuation queries pass nothing and end by themselves. */
	inputChannel?: QueryInputChannel | null,
	/** Set when this query is the top-level conversation (not a nested subagent
	 *  query): its model requests are recorded as `lastTopLevelRequest`. */
	topLevel?: { routerSessionId: string | undefined },
): Promise<ConsumeQueryResult> {
	let capturedSessionId: string | undefined;
	let failure: ClaudeAttemptFailure | undefined;
	let accountProbe: Promise<void> | undefined;

	// The SDK yields a structured rate_limit_event and then THROWS its friendly
	// wrapper ("Claude Code returned an error result: …") from the iterator, which
	// would discard the classified failure below. Carry it on the error instead.
	async function* withAttemptFailure(source: AsyncIterable<SDKMessage>): AsyncGenerator<SDKMessage> {
		try {
			for await (const message of source) yield message;
		} catch (error) {
			throw attachAttemptFailure(error, failure);
		}
	}

	for await (const message of withAttemptFailure(sdkQuery)) {
		if (wasAborted()) break;
		const queryCtx = ctx();
		// Claude's transport can keep emitting ping frames while model output is
		// completely stalled. Counting those as progress disabled the 90s watchdog
		// and let a half-written parallel tool call wait for 47 minutes. Only actual
		// SDK/message progress refreshes the watchdog.
		if (isSdkProgressMessage(message)) activeStreamIdleWatchdogs.get(queryCtx)?.noteChunk();
		if (topLevel && message.type === "stream_event" && (message as any).event?.type === "message_start") {
			const usage = (message as any).event.message?.usage ?? {};
			const request: TopLevelRequest = {
				at: Date.now(),
				model: model.id,
				contextTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
				...(account ? { accountProfileId: account.profileId, claudeConfigDir: account.configDir } : {}),
				...(topLevel.routerSessionId ? { routerSessionId: topLevel.routerSessionId } : {}),
			};
			setLastTopLevelRequest(request);
			keepWarm.noteRequest(request);
		}
		if (account) {
			debug("consumeQuery: managed message", JSON.stringify({
				type: message.type,
				subtype: (message as any).subtype,
				error: (message as any).error,
				eventType: (message as any).event?.type,
				deltaType: (message as any).event?.delta?.type,
				contentType: (message as any).event?.content_block?.type,
			}));
		}
		if (!queryCtx.turnOutput) continue;
		if (!queryCtx.currentPiStream && !(message.type === "assistant" && queryCtx.turnSawToolCall)) continue;

		switch (message.type) {
			case "stream_event":
				processStreamEvent(message, customToolNameToPi, model);
				break;
			case "assistant": {
				const sdkError = (message as any).error;
				if (sdkError && !failure) {
					failure = { kind: classifyClaudeFailure(sdkError), message: String(sdkError) };
				}
				// Claude Code emits a synthetic assistant text block carrying friendly
				// rate/auth error copy before the SDK throws. It is not model output:
				// forwarding it would commit the stream and make safe pre-output
				// account failover impossible. Real streamed deltas were already
				// handled above and keep committedOutput=true.
				if (sdkError && account) break;
				processAssistantMessage(message, model, customToolNameToPi);
				break;
			}
			case "result":
				// The turn is over, so no further model turn can consume a steer:
				// release the input stream. This must run before any early break
				// below — an unclosed channel leaves the child's stdin open and the
				// SDK stream never completes.
				inputChannel?.close();
				// The SDK can label the synthetic friendly rate-limit carrier as a
				// successful result immediately before its iterator throws. Once a
				// managed attempt has a terminal failure signal, that text is still
				// error metadata, not assistant output.
				if (account && failure) break;
				if (!ctx().turnSawStreamEvent && message.subtype === "success") {
					const text = message.result || "";
					// The no-stream-events assistant fallback may have already rendered
					// this exact text (it does not set turnSawStreamEvent) — re-pushing
					// it here is the other half of the duplicated-output bug.
					if (ctx().turnBlocks.some((b: any) => b.type === "text" && b.text === text)) {
						debug("consumeQuery: result text already rendered by assistant fallback; skipping duplicate");
						break;
					}
					ensureTurnStarted();
					ctx().turnBlocks.push({ type: "text", text });
					const idx = ctx().turnBlocks.length - 1;
					ctx().currentPiStream?.push({ type: "text_start", contentIndex: idx, partial: ctx().turnOutput });
					ctx().currentPiStream?.push({ type: "text_delta", contentIndex: idx, delta: text, partial: ctx().turnOutput });
					ctx().currentPiStream?.push({ type: "text_end", contentIndex: idx, content: text, partial: ctx().turnOutput });
				} else if (message.subtype !== "success") {
					const errorLines = Array.isArray((message as any).errors) ? uniqueNonEmptyLines((message as any).errors) : [];
					const errors = errorLines.length > 0 ? errorLines.join("\n") : String((message as any).result || message.subtype || "Claude Code request failed");
					const usageLimit = isUsageLimitMessage(message);
					if (!failure || !failure.rateLimitInfo) {
						failure = { kind: usageLimit ? "rate-limit" : classifyClaudeFailure(errors), message: errors };
					}
					// Managed attempts keep terminal error copy buffered as metadata so a
					// pre-output failure can move to another subscription profile.
					if (account) break;
					if (usageLimit) {
						ctx().handledTerminalError = true;
						releaseHeldThinking(ctx());
						ctx().turnOutput.stopReason = "error";
						ctx().turnOutput.errorMessage = errors;
						ctx().currentPiStream?.push({ type: "error", reason: "error", error: ctx().turnOutput });
						ctx().currentPiStream?.end();
						ctx().currentPiStream = null;
					}
				}
				break;
			case "system":
				if ((message as any).subtype === "init" && (message as any).session_id) {
					capturedSessionId = (message as any).session_id;
					// Also on this message's query context, so the connector-call audit
					// trail can name the child session that executed a call — including
					// from the teardown flush, which runs outside this function's scope.
					queryCtx.childSessionId = capturedSessionId;
					noteFastModeDisabledReason(message, bridgeConfig);
					if (account && router && !accountProbe) {
						accountProbe = Promise.allSettled([
							sdkQuery.accountInfo().then((info) => router.recordIdentity(account.profileId, {
								email: info.email,
								organization: info.organization,
								subscriptionType: info.subscriptionType,
							})),
							sdkQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()
								.then((usage) => router.recordUsage(account.profileId, usage)),
						]).then(() => undefined);
					}
				} else if ((message as any).subtype === "model_refusal_fallback") {
					const originalModel = (message as any).original_model;
					const fallbackModel = (message as any).fallback_model;
					const scope = (message as any).scope;
					debug("consumeQuery: model_refusal_fallback", JSON.stringify({ originalModel, fallbackModel, scope }));
					// The bridge never passes `fallbackModel`; Claude Code's own
					// category refusal fallback (Opus 5.5 -> Opus 5 / Opus 4.8) rerouted
					// on its own and made the swap persistent for its session. A
					// "local" scope is a side question or subagent and leaves the
					// session model alone; anything else is a substitution the pi
					// session must not inherit.
					if (scope !== "local" && typeof fallbackModel === "string") {
						noteModelSubstitution(typeof originalModel === "string" ? originalModel : model.id, fallbackModel, "model_refusal_fallback");
					}
				}
				break;
			case "user":
				// Mostly the SDK echoing the prompt back — nothing to render. The one
				// thing worth reading is a child-executed tool's real result, which
				// arrives here and nowhere else.
				noteChildExecutedToolResults(message);
				break;
			case "rate_limit_event": {
				const info = (message as any).rate_limit_info as Record<string, unknown> | undefined;
				debug("consumeQuery: rate_limit_event", JSON.stringify(info).slice(0, 300));
				if (info?.status === "rejected") {
					const rateLimitType = rateLimitTypeFromInfo(info);
					const resetAt = rateLimitResetFromInfo(info);
					const resetAtMs = rateLimitResetMs(info);
					const reason = `${rateLimitType ?? "unknown"} rate limit`;
					failure = { kind: "rate-limit", message: reason, rateLimitInfo: info };
					if (account && router) {
						router.recordRateLimit(account.profileId, info, model.id);
					} else {
						const resetsAt = formatResetTimestamp(resetAtMs ?? resetAt);
						emitRateLimitEvent({
							model: model.id,
							provider: model.provider,
							rateLimitType,
							reason,
							resetAt,
							...(Number.isFinite(resetAtMs) ? { resetAtMs } : {}),
							source: "claude-bridge",
							status: "rejected",
						});
						piUI?.notify(`${RATE_LIMIT_TOKEN} Claude ${reason} hit — resets ${resetsAt}`, "warning");
					}
				} else if (info?.status === "allowed_warning") {
					const warning = formatAllowedRateLimitWarning(info);
					if (warning) piUI?.notify(warning, "warning");
					else debug("consumeQuery: suppressed low/ambiguous allowed_warning rate_limit_event", JSON.stringify(info).slice(0, 300));
				}
				break;
			}
			default:
				debug("consumeQuery: unhandled SDK message type", message.type);
				break;
		}
		// noteChunk runs before message processing so its timestamp reflects when
		// the SDK event arrived. Refresh again after processing because a child-
		// executed connector result can make the stream monitorable again.
		activeStreamIdleWatchdogs.get(queryCtx)?.refresh();
	}

	if (accountProbe) {
		await Promise.race([
			accountProbe,
			new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
		]);
	}
	debug(`consumeQuery: for-await loop exited, wasAborted=${wasAborted()}, capturedSessionId=${capturedSessionId?.slice(0, 8) ?? "none"}, failure=${failure?.kind ?? "none"}`);
	return { capturedSessionId, failure };
}

// Claim the primary-instance token for this module instance if unclaimed, and
// report whether this instance is the primary. First-loaded instance wins,
// UNCONDITIONALLY (before any credential check), so a later subagent load can
// never become primary and steal registration ownership.
function claimPrimaryInstance(): boolean {
	const g = globalThis as Record<symbol, any>;
	if (!g[PRIMARY_INSTANCE_KEY]) g[PRIMARY_INSTANCE_KEY] = streamClaudeAgentSdk;
	return g[PRIMARY_INSTANCE_KEY] === streamClaudeAgentSdk;
}

// Release both process-global tokens this instance owns. Called on
// session_shutdown (incl. /reload) so the freshly loaded instance starts clean.
// NOTE: this does NOT unregister the provider — pi's provider registry is
// process-lifetime state that survives module reload; the next loaded instance
// simply upserts its own provider object over ours (registerNativeProvider is
// replace-by-id), and logout-hiding is the provider's own auth check.
function releaseProviderTokens(event: string): void {
	const g = globalThis as Record<symbol, any>;
	if (g[CLAUDE_BRIDGE_ACCOUNT_HOST_SYMBOL] === BRIDGE_ACCOUNT_HOST) {
		g[CLAUDE_BRIDGE_ACCOUNT_HOST_SYMBOL] = undefined;
	}
	if (g[SIDE_QUESTION_HOST_SYMBOL] === SIDE_QUESTION_HOST) {
		g[SIDE_QUESTION_HOST_SYMBOL] = undefined;
	}
	if (g[ACTIVE_STREAM_SIMPLE_KEY] === streamClaudeAgentSdk) {
		debug(`${event}: clearing ACTIVE_STREAM_SIMPLE_KEY`);
		g[ACTIVE_STREAM_SIMPLE_KEY] = undefined;
	}
	if (g[PRIMARY_INSTANCE_KEY] === streamClaudeAgentSdk) {
		debug(`${event}: clearing PRIMARY_INSTANCE_KEY`);
		g[PRIMARY_INSTANCE_KEY] = undefined;
	}
}

// Native (pi >=0.81) provider registration. Run at extension load, on every
// session_start, and at pre-spawn.
//
// 2.x registers UNCONDITIONALLY (once primary): credential-driven availability
// is the provider's own auth.check/resolve reporting configured-ness, so pi
// hides/shows claude-bridge models itself — the 1.x register/unregister state
// machine (decideRegistration) is gone. What each trigger does now:
//   - load: build + register the provider (queued by the loader until bindCore).
//   - session_start: re-upsert the SAME provider object. registerNativeProvider
//     is upsert-by-id and kicks pi's model-snapshot/availability refresh, so a
//     `claude login`/logout since the last session boundary is reflected
//     deterministically — the same guarantee the 1.x re-check gave — without
//     depending on pi's own refresh cadence.
//   - pre-spawn: same re-upsert, from the fail-fast path, so a mid-session
//     logout also flips availability at first use.
// Non-primary instances (subagents) never touch registration: pi's native
// registry REPLACES by id, so an unguarded subagent re-register would swap in
// its own streamSimple — the exact split-brain the tokens exist to prevent.
// On a pre-0.81 host the extension declines loudly (once) instead of
// registering wrongly through the legacy overload.
const nativeProviderInstances = new Map<string, unknown>();
let notifiedNativeUnsupported = false;

function applyProviderRegistration(trigger: string): void {
	const pi = extensionApi;
	if (!pi) { debug(`${trigger}: applyProviderRegistration skipped — no extensionApi`); return; }
	const g = globalThis as Record<symbol, any>;
	const isPrimary = claimPrimaryInstance();
	if (!isPrimary) {
		debug(`${trigger}: registration noop — non-primary instance (module=${moduleInstanceId})`);
		return;
	}
	if (!supportsNativeProvider(_piAi)) {
		debug(`${trigger}: host pi-ai lacks createProvider; refusing to register (module=${moduleInstanceId})`);
		if (!notifiedNativeUnsupported) {
			notifiedNativeUnsupported = true;
			safeNotify(NATIVE_PROVIDER_UNSUPPORTED_MESSAGE, "error");
		}
		return;
	}
	const credentialed = hasClaudeCredentials() || Boolean(resolveClaudeAccountRouter());
	debug(`${trigger}: native registration upsert, credentialed=${credentialed} (module=${moduleInstanceId})`);
	// Prime the default account's connector inventory when it exists. Explicit
	// managed profiles are primed in their selected child environment per request.
	if (hasClaudeCredentials() && connectorsEnabledFor(loadConfig(process.cwd()))) primeConnectorServers();
	// Claim ordering: stream guard BEFORE registerProvider so a concurrent
	// subagent can never observe a registered provider without an owner.
	g[ACTIVE_STREAM_SIMPLE_KEY] = streamClaudeAgentSdk;
	try {
		const authProbe = () => hasClaudeCredentials() || Boolean(resolveClaudeAccountRouter());
		const providerFor = (providerId: string, providerName: string): unknown => {
			let provider = nativeProviderInstances.get(providerId);
			if (!provider) {
				provider = buildNativeProvider(
					_piAi,
					MODELS,
					streamClaudeAgentSdk as (...args: unknown[]) => unknown,
					process.env,
					authProbe,
					providerId,
					providerName,
				);
				nativeProviderInstances.set(providerId, provider);
			}
			return provider;
		};
		// pi-claude is canonical. Keep the old id registered as a compatibility
		// alias so saved sessions can resume while Ctrl+P/settings move cleanly.
		(pi.registerProvider as (provider: unknown) => void)(
			providerFor(PROVIDER_ID, "Pi Claude"),
		);
		try {
			(pi.registerProvider as (provider: unknown) => void)(
				providerFor(LEGACY_PROVIDER_ID, "Pi Claude (legacy alias)"),
			);
		} catch (legacyError) {
			debug(`${trigger}: legacy provider alias registration failed:`, legacyError);
		}
	} catch (err) {
		// Self-heal: release ONLY the stream guard we just claimed so a later
		// re-check retries cleanly. Keep PRIMARY_INSTANCE_KEY: releasing it would
		// reopen the subagent ownership-steal window.
		if (g[ACTIVE_STREAM_SIMPLE_KEY] === streamClaudeAgentSdk) g[ACTIVE_STREAM_SIMPLE_KEY] = undefined;
		debug(`${trigger}: registerProvider threw; released stream guard for retry (kept primary):`, err);
	}
}

interface SummarySubstitute {
	model: Model<any>;
	effort?: EffortLevel;
	/** The model of the session being summarized. */
	sessionModel: Model<any>;
}

/** The summaryModelOverrides entry for a session model: an exact key wins,
 *  otherwise the longest key ending in `*` whose prefix matches, so
 *  `claude-fable-*` also covers Fable versions released after it was set. */
function matchSummaryOverride(
	target: string,
	overrides: Record<string, SummaryModelOverride>,
): SummaryModelOverride | undefined {
	let best: { prefix: string; override: SummaryModelOverride } | undefined;
	for (const [key, override] of Object.entries(overrides)) {
		const normalized = normalizeEffortOverrideModelKey(key);
		if (normalized === target) return override;
		if (!normalized.endsWith("*")) continue;
		const prefix = normalized.slice(0, -1);
		if (!target.startsWith(prefix)) continue;
		if (!best || prefix.length > best.prefix.length) best = { prefix, override };
	}
	return best?.override;
}

/** The bridge model configured to write this session model's summaries, if any. */
function resolveSummarySubstitute(model: Model<any>, providerConfig: Config["provider"] | undefined): SummarySubstitute | undefined {
	const target = normalizeEffortOverrideModelKey(model.id);
	const override = matchSummaryOverride(target, providerConfig?.summaryModelOverrides ?? {});
	if (override) {
		const substituteId = normalizeEffortOverrideModelKey(override.model);
		if (substituteId === target) return undefined;
		const entry = MODELS.find((candidate) => candidate.id === substituteId);
		if (!entry) {
			debug(`provider: summary model ${override.model} for ${model.id} is not a bridge model; the session model writes the summary`);
			return undefined;
		}
		return {
			model: { ...model, id: entry.id, name: entry.name, contextWindow: entry.contextWindow, maxTokens: entry.maxTokens, thinkingLevelMap: entry.thinkingLevelMap },
			effort: override.effort as EffortLevel | undefined,
			sessionModel: model,
		};
	}
	return undefined;
}

/** A summary written by a substitute model runs under its own router session
 *  key: binding the substitute to the conversation's key would move the
 *  conversation's account affinity to the substitute's model scope, and the
 *  next turn on the session model would rerank and rewrite its prompt cache. */
function summaryRouterSessionId(sessionId: string | undefined): string {
	return `${sessionId?.trim() || "default"}#summary`;
}

/** Pi's summary request, written by the configured substitute model when there
 *  is one. Like Aider's weak model, the substitute only ever narrows the cost:
 *  no eligible account, the session's own account, or a failure before any
 *  output all fall back to the session model, so a summary is never lost to the
 *  substitution. */
function streamOneShotSummaryRequest(model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const cwd = (options as { cwd?: string } | undefined)?.cwd ?? process.cwd();
	const cached = cachedSummaryRun(model, context, options);
	if (!cached) return streamIsolatedSummaryRequest(model, context, options, cwd);
	const stream = newAssistantMessageEventStream();
	withFallback(stream, cached, () => streamIsolatedSummaryRequest(model, context, options, cwd), options?.signal, "cached summary");
	return stream;
}

/** One idle cache warm-up per stretch for the top-level conversation (keep-warm.ts). */
const keepWarm = new KeepWarmScheduler({
	settings: () => keepWarmSettings(loadConfig(sharedSession?.cwd ?? process.cwd()).provider?.keepWarm),
	state: () => {
		const request = lastTopLevelRequest;
		const session = sharedSession;
		const router = resolveClaudeAccountRouter();
		return {
			lastRequest: request,
			liveQuery: stackDepth() !== 0 || ctx().activeQuery !== null,
			session,
			base: sideQuestionBase(),
			accountRoutable: router && request
				? router.current(request.model, request.routerSessionId)?.profileId === (session?.accountProfileId ?? null)
				: undefined,
		};
	},
	warm: (signal) => new Promise<WarmUsage>((resolve, reject) => {
		const session = sharedSession;
		const base = sideQuestionBase();
		const request = lastTopLevelRequest;
		if (!session || !base || !request) { reject(new Error("no shared session")); return; }
		const model = MODELS.find((candidate) => candidate.id === request.model);
		if (!model) { reject(new Error(`${request.model} is not a bridge model`)); return; }
		const router = resolveClaudeAccountRouter();
		const account: ClaudeAccountRoute | undefined = session.accountProfileId
			? { profileId: session.accountProfileId, label: session.accountProfileId, ...(session.claudeConfigDir ? { configDir: session.claudeConfigDir } : {}) }
			: undefined;
		debug(`keep-warm: warming ${session.sessionId.slice(0, 8)} model=${request.model} lastContext=${request.contextTokens} idle=${Math.round((Date.now() - request.at) / 1000)}s`);
		const stream = driveSummaryQuery({ ...(model as unknown as Model<any>), api: "claude-bridge", provider: PROVIDER_ID }, { signal } as SimpleStreamOptions, {
			createStream: newAssistantMessageEventStream,
			queryFactory: sdkQueryFactory,
			queryOptions: { ...cachedSummaryOptions(base.buildOptions(), session.sessionId), ...makeCliDebugOptions("keep-warm") },
			blocks: [{ type: "text", text: KEEP_WARM_PROMPT }],
			account,
			router,
			label: "keep-warm",
			rejectToolUse: true,
		});
		void (async () => {
			try {
				for await (const event of stream) {
					if (event.type === "done") {
						const { input, output, cacheRead, cacheWrite } = event.message.usage;
						// Only a request that read the conversation from cache refreshed
						// it; a cold or mismatched prefix (low read) must not count as a
						// warm-up, or the router would keep the session on its account
						// for a cache that is gone.
						if (cacheRead < request.contextTokens * KEEP_WARM_MIN_CACHE_READ_SHARE) {
							reject(new Error(`warm-up read ${cacheRead} of ${request.contextTokens} context tokens from cache (wrote ${cacheWrite}); not counted`));
							return;
						}
						resolve({ input, output, cacheRead, cacheWrite });
						return;
					}
					if (event.type === "error") {
						reject(new Error(event.error.errorMessage ?? "keep-warm request failed"));
						return;
					}
				}
				reject(new Error("keep-warm stream ended without a result"));
			} catch (error) {
				reject(error);
			}
		})();
	}),
	onWarmed: (usage, request) => {
		const session = sharedSession;
		if (session?.accountProfileId) resolveClaudeAccountRouter()?.recordCacheWarm?.(session.accountProfileId, request.routerSessionId, request.model);
		debug(`keep-warm: done cacheRead=${usage.cacheRead} cacheWrite=${usage.cacheWrite} in=${usage.input} out=${usage.output}`);
		// A later process (Daseo unloads an idle Pi at 60 minutes) reads this to
		// know the cache outlived the last request (idle-compact.ts).
		if (idleCompactSettings(loadConfig(session?.cwd ?? process.cwd()).provider?.idleCompact).enabled) {
			try {
				extensionApi?.appendEntry(CACHE_WARM_CUSTOM_TYPE, { at: Date.now(), model: request.model, cacheRead: usage.cacheRead });
			} catch (error) {
				debug(`keep-warm: could not record the warm-up: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		diagDump("cache_keep_warm", {
			model: request.model,
			sessionId: session?.sessionId,
			account: session?.accountProfileId ?? null,
			lastContextTokens: request.contextTokens,
			idleMs: Date.now() - request.at,
			...usage,
		});
	},
	onFailed: (error, request) => {
		debug(`keep-warm: failed: ${error instanceof Error ? error.message : String(error)}`);
		diagDump("cache_keep_warm_failed", { model: request.model, idleMs: Date.now() - request.at, error: error instanceof Error ? error.message : String(error) });
	},
});

export function __testKeepWarm(): KeepWarmScheduler {
	return keepWarm;
}

export const __testIdleCompact = {
	run: (event: Parameters<typeof compactBeforeIdleReturn>[0], piCtx: Parameters<typeof compactBeforeIdleReturn>[1]) => compactBeforeIdleReturn(event, piCtx),
	noteFailure: (event: { aborted: boolean; fromExtension: boolean }) => noteIdleCompactFailure(event),
};

/** This process's own record of the conversation's last cache refresh: its last top-level request, or a later warm-up of it. */
function liveCacheActivity(): CacheActivity | undefined {
	const request = lastTopLevelRequest;
	if (!request) return undefined;
	const warmedAt = keepWarm.status().lastWarmAt;
	return { at: Math.max(request.at, warmedAt ?? 0), model: request.model, contextTokens: request.contextTokens };
}

let idleCompactInFlight = false;
let idleCompactFailure: CompactFailure | undefined;

/** Pi's `session_compact_failed`: kept only for the idle compaction this bridge started. */
function noteIdleCompactFailure(event: { aborted: boolean; fromExtension: boolean }): void {
	if (idleCompactInFlight) idleCompactFailure = { aborted: event.aborted, fromExtension: event.fromExtension };
}

/**
 * Pi's `input` handler: compact a large conversation whose cache expired before
 * the message goes out (idle-compact.ts). Returns the handler result.
 */
async function compactBeforeIdleReturn(event: { source: "interactive" | "rpc" | "extension"; streamingBehavior?: "steer" | "followUp" }, piCtx: ExtensionContext): Promise<{ action: "continue" } | { action: "handled" }> {
	const settings = idleCompactSettings(loadConfig(piCtx.cwd).provider?.idleCompact);
	if (!settings.enabled) return { action: "continue" };
	const model = piCtx.model && isClaudeProvider(piCtx.model.provider) ? piCtx.model.id : undefined;
	let view: ReturnType<typeof readSessionCacheActivity> = { activity: undefined, compactedSince: false };
	try {
		view = readSessionCacheActivity(piCtx.sessionManager.getBranch());
	} catch (error) {
		debug(`idle-compact: could not read the session branch: ${error instanceof Error ? error.message : String(error)}`);
	}
	const activity = mergeCacheActivity(view.activity, liveCacheActivity());
	const now = Date.now();
	const refusal = idleCompactRefusal({
		settings,
		model,
		idle: piCtx.isIdle() && !piCtx.hasPendingMessages(),
		streaming: event.streamingBehavior !== undefined,
		source: event.source,
		inFlight: idleCompactInFlight,
		activity,
		compactedSince: view.compactedSince,
		now,
	});
	if (refusal) {
		debug(`idle-compact: not compacting (${refusal})`);
		return { action: "continue" };
	}
	const idleMs = now - activity!.at;
	debug(`idle-compact: compacting before the message: model=${model} context=${activity!.contextTokens} idle=${Math.round(idleMs / 60_000)}min`);
	diagDump("idle_compact_start", { model, contextTokens: activity!.contextTokens, idleMs });
	idleCompactInFlight = true;
	idleCompactFailure = undefined;
	const started = Date.now();
	try {
		const outcome = await runCompaction((options) => piCtx.compact(options), () => idleCompactFailure);
		diagDump("idle_compact_end", { model, contextTokens: activity!.contextTokens, idleMs, durationMs: Date.now() - started, ...outcome });
		if (outcome.kind === "cancelled") {
			debug("idle-compact: the user stopped the compaction; the message is not sent");
			return { action: "handled" };
		}
		if (outcome.kind === "failed") debug(`idle-compact: compaction failed (${outcome.error}); sending the message on the full context`);
		return { action: "continue" };
	} finally {
		idleCompactInFlight = false;
		idleCompactFailure = undefined;
	}
}

/** The summary written by the conversation's own resumed session while its
 *  prompt cache is warm (cached-summary.ts), or undefined when any condition
 *  for that fails. */
function cachedSummaryRun(model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream | undefined {
	const promptText = extractUserPrompt(context.messages);
	const note = takeCompactionNote(promptText);
	if (!note) {
		debug("provider: summary request matches no noted compaction; one-shot path");
		return undefined;
	}
	const base = sideQuestionBase();
	const session = sharedSession;
	const refusal = cachedSummaryRefusal({
		note,
		promptText,
		liveQuery: ctx().activeQuery !== null,
		nested: stackDepth() !== 0,
		session,
		base,
		lastRequest: lastTopLevelRequest,
		model: model.id,
		now: Date.now(),
	});
	if (refusal || !session || !base || !note.boundary || !promptText) {
		debug(`provider: compaction summary takes the one-shot path: ${refusal ?? "missing state"}`);
		return undefined;
	}
	// A session model with a summary substitute (summaryModelOverrides, e.g.
	// Fable -> Opus) keeps the substitute's isolated request. David-Daniel set
	// that override (2026-10-23) to keep summaries off the Fable window, the
	// scarcest meter (claude-fable-first policy); a cached summary would be
	// written by the session model itself and spend that window, even though it
	// costs less on the all-model weekly limit.
	const substitute = resolveSummarySubstitute(model, loadConfig(session.cwd).provider);
	if (substitute && substitute.model.id !== model.id) {
		debug(`provider: compaction summary takes the one-shot path: ${model.id} summaries are written by ${substitute.model.id} (summaryModelOverrides)`);
		return undefined;
	}
	const instructions = summaryInstructions(promptText)!;
	const prompt = buildCachedSummaryPrompt(context.systemPrompt, instructions, note.boundary);
	const router = resolveClaudeAccountRouter();
	const account: ClaudeAccountRoute | undefined = session.accountProfileId
		? { profileId: session.accountProfileId, label: session.accountProfileId, ...(session.claudeConfigDir ? { configDir: session.claudeConfigDir } : {}) }
		: undefined;
	debug("provider: compaction summary from the warm session cache",
		`model=${model.id} session=${session.sessionId.slice(0, 8)} idle=${Math.round((Date.now() - lastTopLevelRequest!.at) / 1000)}s`,
		`lastContext=${lastTopLevelRequest!.contextTokens} promptChars=${prompt.length} (one-shot prompt ${promptText.length})`);
	return driveSummaryQuery(model, options, {
		createStream: newAssistantMessageEventStream,
		queryFactory: sdkQueryFactory,
		queryOptions: { ...cachedSummaryOptions(base.buildOptions(), session.sessionId), ...makeCliDebugOptions("cached-summary") },
		blocks: [{ type: "text", text: prompt }],
		account,
		router,
		label: "cached summary",
		rejectToolUse: true,
	});
}

function streamIsolatedSummaryRequest(model: Model<any>, context: Context, options: SimpleStreamOptions | undefined, cwd: string): AssistantMessageEventStream {
	const substitute = resolveSummarySubstitute(model, loadConfig(cwd).provider);
	if (!substitute) return runOneShotSummary(model, context, options, cwd);

	const stream = newAssistantMessageEventStream();
	void (async () => {
		try {
			let forwarded = false;
			for await (const event of runOneShotSummary(substitute.model, context, options, cwd, substitute)) {
				if (!forwarded && event.type === "error" && event.reason !== "aborted" && !options?.signal?.aborted) {
					debug(`provider: summary by ${substitute.model.id} not available (${String(event.error.errorMessage ?? "").slice(0, 200)}); ${model.id} writes it`);
					for await (const fallbackEvent of runOneShotSummary(model, context, options, cwd)) stream.push(fallbackEvent);
					stream.end();
					return;
				}
				forwarded = true;
				stream.push(event);
			}
			stream.end();
		} catch (error) {
			const output: AssistantMessage = {
				role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "error", timestamp: Date.now(),
				errorMessage: error instanceof Error ? error.message : String(error),
			};
			stream.push({ type: "error", reason: "error", error: output });
			stream.end();
		}
	})();
	return stream;
}

function runOneShotSummary(
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	cwd: string,
	substitute?: SummarySubstitute,
): AssistantMessageEventStream {
	return streamOneShotSummary(model, context, options, {
		cwd,
		createStream: newAssistantMessageEventStream,
		queryFactory: sdkQueryFactory,
		activeQuery: ctx().activeQuery !== null,
		prepare: () => {
			const missingAccount = missingClaudeAccountMessage();
			if (missingAccount) return { status: "failed", message: missingAccount };
			const router = resolveClaudeAccountRouter();
			let account: ClaudeAccountRoute | undefined;
			if (router) {
				const routerSessionId = substitute ? summaryRouterSessionId(options?.sessionId) : options?.sessionId;
				const acquisition = acquireRequestAccount(router, model, routerSessionId, []);
				if (acquisition.status === "unavailable") return { ...acquisition, status: "failed" };
				account = acquisition.account;
				// The substitute must not spend the window of the account the
				// conversation itself runs on (for Fable, the 5-hour window Opus has
				// to stay off); the session model writes the summary instead.
				const sessionAccount = substitute ? router.current(substitute.sessionModel.id, options?.sessionId) : undefined;
				if (sessionAccount && account && sessionAccount.profileId === account.profileId) {
					return { status: "failed", message: `summary model ${model.id} would share the session's account ${account.label ?? account.profileId}` };
				}
			}
			const providerSettings = loadConfig(cwd).provider ?? {};
			const effort = substitute?.effort ?? resolveRequestEffort(model, options?.reasoning, providerSettings);
			const claudeExecutable = resolveClaudeExecutable(providerSettings.pathToClaudeCodeExecutable);
			try {
				if (claudeExecutable) preflightClaudeExecutable(claudeExecutable, cwd);
			} catch (error) {
				return { status: "failed", message: error instanceof Error ? error.message : String(error) };
			}
			return {
				status: "ready",
				account,
				router,
				// Connectors stay off: a summary never calls tools.
				env: buildChildEnv(account, false),
				effort,
				extraArgs: effortExtraArgs(effort),
				fastMode: providerSettings.fastMode === true,
				...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
			};
		},
	});
}

/** Provider entry point. Pi calls this for each new prompt and each tool result.
 *  Two cases: tool result delivery (active query) or fresh query. Pi 0.86+
 *  passes a TranscriptContext; everything below reads the Context shape, so it
 *  is normalized once here (see transcript-context.ts). */
export function streamClaudeAgentSdk(model: Model<any>, context: Context | TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
	return streamWithContext(model, toLegacyContext(context), options);
}

/** Waits for `settlingCtx`'s query to finish tearing down, then runs the same
 *  provider call again and pipes its events into `stream`, which pi already
 *  holds. Used when a call arrives while the live query is being discarded. */
function rerunAfterQuerySettlement(settlingCtx: QueryContext, stream: AssistantMessageEventStream, model: Model<any>, context: Context, options?: SimpleStreamOptions): void {
	void (async () => {
		try {
			await settlingCtx.waitForQuerySettlement();
			const resumed = streamWithContext(model, context, options);
			for await (const event of resumed) stream.push(event);
			stream.end();
		} catch (error) {
			const output: AssistantMessage = {
				role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "error", timestamp: Date.now(),
				errorMessage: error instanceof Error ? error.message : String(error),
			};
			stream.push({ type: "error", reason: "error", error: output });
			stream.end();
		}
	})();
}

function streamWithContext(model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	// Pi's compaction and branch summaries are self-contained completions, not
	// turns of this conversation. They run as an isolated one-shot query ahead of
	// every session path below — in particular ahead of tool-result delivery, which
	// would otherwise write the summary prompt into a live tool-use query as a
	// steer and deadlock it (see one-shot-summary.ts).
	if (isOneShotSummaryRequest(options)) return streamOneShotSummaryRequest(model, context, options);

	// Extension completions (page answers, search summaries) carry no marker but
	// have the same self-contained shape; they take the same isolated path. Top
	// level only: a pushed (subagent) context's first prompt is a lone user
	// message too, and must stay a turn of that context.
	if (stackDepth() === 0) {
		const liveQuery = ctx().activeQuery !== null;
		if (isSelfContainedCompletion(context, { activeQuery: liveQuery, lastTurnSystemPrompt: lastTopLevelTurnSystemPrompt })) {
			diagDump("self_contained_completion_one_shot", {
				activeQuery: liveQuery,
				waitingToolCalls: ctx().pendingToolCalls.size,
				promptChars: extractUserPrompt(context.messages)?.length ?? 0,
				systemChars: (context.systemPrompt ?? "").length,
			});
			return streamOneShotSummaryRequest(model, context, options);
		}
		lastTopLevelTurnSystemPrompt = context.systemPrompt ?? "";
	}

	const stream = newAssistantMessageEventStream();
	scopeModelSubstitutionStreak(options?.sessionId);

	// DEBUG: trace followUp message triggering
	const lastMsgRole = context.messages[context.messages.length - 1]?.role;
	const cwd = (options as { cwd?: string } | undefined)?.cwd ?? process.cwd();
	debug(`provider: streamClaudeAgentSdk called, activeQuery=${!!ctx().activeQuery}, lastMsgRole=${lastMsgRole}, isReentrant=${ctx().activeQuery !== null}`);

	// Pi can acknowledge an abort a few milliseconds before this provider's SDK
	// consumer finishes teardown. A prompt sent in that window used to enter the
	// active-query tool-result path, emit an empty aborted turn, and disappear.
	// Keep its provider stream open, wait for the dying query to release the
	// context, then run the prompt normally through a fresh query.
	if (ctx().activeQuery && ctx().abortRequested && lastMsgRole === "user") {
		debug("provider: user prompt arrived during abort teardown — deferring until query settlement");
		rerunAfterQuerySettlement(ctx(), stream, model, context, options);
		return stream;
	}

	// --- Compaction during an active query ---
	// Pi's threshold auto-compaction can fire inside a tool loop, between a tool
	// result and the next model request. The live query is then running on the
	// pre-compaction transcript: delivering this turn's results into it keeps
	// the model on the full history, pi's threshold check fires again after
	// every tool round, and each repeat is another full summary call. Discard
	// the query instead and re-run the turn after it settles; with no active
	// query the re-run takes the REBUILD path (rebuildReason=session_compact)
	// from pi's compacted context — summary, kept tail, and the tool results pi
	// just appended — and continues from the tool-result tail. Top-level only:
	// tearing down a pushed (subagent) context pops back to its parent, and the
	// re-run would then discard the parent's live query as well.
	const historyRewrite = isCompactionRebuild(sharedSession) ? sharedSession!.rebuildReason! : ctx().pendingHistoryRewrite;
	if (ctx().activeQuery && !ctx().abortRequested && stackDepth() === 0 && historyRewrite) {
		const restartCtx = ctx();
		const rebuildReason = historyRewrite;
		debug("provider: compaction during active query — restarting query on compacted history");
		diagDump("compaction_active_query_restart", {
			reason: rebuildReason,
			sessionId: sharedSession?.sessionId.slice(0, 8),
			contextMessages: context.messages.length,
			lastMsgRole,
			toolResults: extractAllToolResults(context).length,
			waitingToolCalls: restartCtx.pendingToolCalls.size,
			queuedResults: restartCtx.pendingResults.size,
		});
		// markRebuild normally reported the interrupted delivery already; report
		// it here otherwise (a no-op when it did), so teardown's own report cannot
		// relabel the rebuild as a generic query-teardown mismatch.
		reportToolResultMismatch(restartCtx, rebuildReason, cwd);
		// The killed child may still flush a late record into its jsonl; take a
		// fresh session id so that write cannot land in the rebuilt file. With no
		// shared session yet, teardown creates one from the child's session id.
		if (sharedSession) setSharedSession({ ...sharedSession, needsRebuild: true, rebuildReason, forceRotate: true });
		restartCtx.pendingHistoryRewrite = rebuildReason;
		restartCtx.requestCompactionRestart();
		rerunAfterQuerySettlement(restartCtx, stream, model, context, options);
		return stream;
	}

	// --- Model substitution during an active query ---
	// Claude Code answered this query with another model than requested (its
	// refusal fallback) and keeps the swap for its session. Delivering the
	// results would keep every later tool round on the substitute, and steers
	// and follow-ups keep the query live, so a restart "on the next prompt"
	// may never come (652 Opus 5 turns in one Opus 5.5 session, 2026-09-29).
	// Discard the query the way a compaction does; the re-run takes the REBUILD
	// path (rebuildReason=model-substitution, forceRotate: a fresh session id,
	// never a resume of the swapped one) from pi's context, which already holds
	// the substituted turn, its tool results, and any steer. After
	// MODEL_SUBSTITUTION_RESTART_CAP consecutive restarts that were substituted
	// again, deliver normally and say so once. Top-level only, as above.
	const substitution = ctx().pendingModelSubstitution;
	if (ctx().activeQuery && !ctx().abortRequested && stackDepth() === 0 && substitution) {
		const restartCtx = ctx();
		restartCtx.pendingModelSubstitution = null;
		const diag = {
			requested: substitution.requested,
			reported: substitution.reported,
			sessionId: (sharedSession?.sessionId ?? restartCtx.childSessionId)?.slice(0, 8),
			contextMessages: context.messages.length,
			waitingToolCalls: restartCtx.pendingToolCalls.size,
		};
		if (modelSubstitutionStreak.restarts < MODEL_SUBSTITUTION_RESTART_CAP) {
			modelSubstitutionStreak.restarts += 1;
			debug(`provider: model substitution during active query — restarting on a fresh Claude session (${modelSubstitutionStreak.restarts}/${MODEL_SUBSTITUTION_RESTART_CAP})`);
			diagDump("model_substitution_restart", { ...diag, restart: modelSubstitutionStreak.restarts });
			// Report the interrupted delivery as expected now, so teardown's own
			// report cannot relabel it as a generic query-teardown mismatch.
			reportToolResultMismatch(restartCtx, "model-substitution", cwd, { expectedInterruption: true });
			if (sharedSession) setSharedSession({ ...sharedSession, needsRebuild: true, forceRotate: true, rebuildReason: "model-substitution" });
			restartCtx.modelSubstitutionRestartRequested = true;
			restartCtx.requestCompactionRestart();
			rerunAfterQuerySettlement(restartCtx, stream, model, context, options);
			return stream;
		}
		if (!modelSubstitutionStreak.capNotified) {
			modelSubstitutionStreak.capNotified = true;
			diagDump("model_substitution_restart_capped", { ...diag, restarts: modelSubstitutionStreak.restarts });
			safeNotify(
				`Pi Claude: Claude Code keeps answering with ${modelDisplayName(substitution.reported)} instead of ${modelDisplayName(substitution.requested)} ` +
				`after ${modelSubstitutionStreak.restarts} restarts; the session continues on ${modelDisplayName(substitution.reported)} until you restart the agent or switch model.`,
				"warning",
			);
		}
	}

	// --- Tool result delivery ---
	// Pi appends tool results to context and calls back. Extract this turn's results
	// (everything after the last assistant message) and match against waiting MCP
	// handlers. Results that arrive before their handler get queued in pendingResults.
	if (ctx().activeQuery) {
		const queryCtx = ctx();
		queryCtx.currentPiStream = stream;
		queryCtx.resetTurnState(model);
		activeStreamIdleWatchdogs.get(queryCtx)?.refresh();

		// --- Live steering ---
		// pi drains its steer queue at the turn boundary and hands the message over
		// with this turn's tool results. Writing it to the child's open input
		// stream HERE, before those results resolve below, is the whole point: once
		// they resolve the child may already be sampling, and the message would
		// land a turn late or not at all. Written first, the CLI coalesces it into
		// the next model turn — the same boundary pi's native providers drain at
		// and the same one codex uses (pending input read before each model
		// request).
		//
		// Only inject while handlers are still waiting. That proves the child is
		// blocked on us, so another model turn is guaranteed to exist to consume
		// the message, and a steer can never be written into a run that is about to
		// end. Everything else falls through to the after-query replay below — the
		// same shape as codex rejecting a steer that lost the race to the turn
		// boundary and re-queueing it.
		let steerInjected = false;
		if (canInjectSteer(queryCtx, lastMsgRole)) {
			const steer = extractDeferredUserPrompt(context.messages);
			if (steer) {
				steerInjected = queryCtx.inputChannel.push(deferredUserPromptToBlocks(steer));
				if (steerInjected) {
					debug(`provider: steer written to live query: ${steer.text.slice(0, 60)}${steer.blocks ? " [+images]" : ""}`);
					diagDump("steer_injected_live", {
						textLength: steer.text.length,
						hasImages: steer.blocks !== null,
						waitingToolCalls: queryCtx.pendingToolCalls.size,
						injectedThisQuery: queryCtx.inputChannel?.injectedCount ?? 0,
					});
				}
			}
		}

		// Tools Pi activated while running these calls become callable now, in this
		// turn, instead of from the next one.
		registerActivatedTools(context as Context, queryCtx);
		const allResults = extractAllToolResults(context);
		debug(`provider: tool results, ${allResults.length} results, ${queryCtx.pendingToolCalls.size} waiting handlers, ctx.msgs=${context.messages.length}`);
		const unmatchedResultIds: string[] = [];
		for (const result of allResults) {
			const id = result.toolCallId;
			if (id && !queryCtx.hasRecordedToolCall(id)) {
				queryCtx.markToolResultUnmatched(id);
				unmatchedResultIds.push(id);
				debug(`ERROR: tool result [${id}] has no registered tool_call id; refusing to queue or deliver`);
				continue;
			}
			queryCtx.markToolResultDelivered(id);
			if (id && queryCtx.pendingToolCalls.has(id)) {
				const pending = queryCtx.pendingToolCalls.get(id)!;
				queryCtx.pendingToolCalls.delete(id);
				debug(`provider: resolving ${pending.toolName} [${id}]${result.isError ? " (error)" : ""}`, JSON.stringify(result.content).slice(0, 200));
				releaseToolResult(queryCtx, () => pending.resolve(result));
			} else if (id) {
				queryCtx.pendingResults.set(id, result);
				debug(`provider: queued result [${id}] (${queryCtx.pendingResults.size} pending)`);
			} else {
				debug(`WARNING: tool result without toolCallId, cannot match`);
			}
			if (queryCtx.pendingToolCalls.size > 0 && queryCtx.pendingResults.size > 0) {
				debug(`BUG: both maps non-empty! handlers=${queryCtx.pendingToolCalls.size} results=${queryCtx.pendingResults.size}`);
			}
		}
		if (unmatchedResultIds.length > 0) {
			const errorResult: McpResult = {
				content: [{ type: "text", text: `Claude bridge internal error: ${unmatchedResultIds.length} tool result(s) did not match any registered tool_call id. The turn was stopped to avoid delivering tool output to the wrong call. Unmatched ids: ${unmatchedResultIds.slice(0, 8).join(", ")}${unmatchedResultIds.length > 8 ? ", ..." : ""}` }],
				isError: true,
			};
			for (const pending of queryCtx.pendingToolCalls.values()) pending.resolve(errorResult);
			queryCtx.pendingToolCalls.clear();
			reportToolResultMismatch(queryCtx, "unmatched tool result", cwd);
		}
		if (queryCtx.pendingToolCalls.size > 0) {
			// Pi hands back every result of a turn in this one call. A handler still
			// waiting for a call pi was never given (its turn ended before the block
			// finished streaming) is waiting for a result that cannot exist — fail it
			// now so the child continues and the model re-issues the call.
			const failed = failUndeliveredPendingToolCalls(queryCtx);
			if (failed.length > 0) {
				const names = failed.map((call) => call.toolName);
				for (const call of failed) queryCtx.markToolResultResolved(call.id);
				debug(`provider: failed ${failed.length} handler(s) whose call never reached pi: ${names.join(", ")}`);
				diagDump("undelivered_tool_call_failed_fast", { count: failed.length, calls: failed, site: "delivery" });
				appendIntegrityEntry("undelivered_tool_call_failed_fast", { count: failed.length, toolNames: names, site: "delivery" });
				piUI?.notify(`Claude bridge: ${failed.length} tool call(s) arrived after the pi turn ended (${names.slice(0, 6).join(", ")}) and were returned to Claude as errors instead of waiting; the model may re-issue them.`, "warning");
			}
		}
		if (queryCtx.pendingToolCalls.size > 0) {
			debug(`WARNING: ${queryCtx.pendingToolCalls.size} MCP handlers still waiting after delivering ${allResults.length} results`);
			piUI?.notify(`Claude bridge: ${queryCtx.pendingToolCalls.size} tool handler(s) still waiting — provider may be stuck`, "warning");
		}

		// Detect user messages (steer/followUp) that pi injected into context
		// during the active query. This happens when:
		//   - User sends a steer while a tool is executing; pi drains the steer
		//     queue at the turn boundary and appends it to context alongside the
		//     tool result, then calls the provider again.
		//   - A followUp is delivered between tool-result turns.
		// Anything not already written into the live input channel above (no open
		// channel, or no waiting handler to guarantee a next model turn) is saved
		// for replay as a continuation query after consumeQuery ends.
		if (lastMsgRole === "user" && !steerInjected) {
			const userPrompt = extractDeferredUserPrompt(context.messages);
			if (userPrompt) {
				ctx().deferredUserMessages.push(userPrompt);
				debug(
					`provider: deferred user message for replay after query: ${userPrompt.text.slice(0, 60)}${userPrompt.blocks ? " [+images]" : ""}`,
				);
			}
		}

		if (sharedSession) sharedSession.cursor = context.messages.length;
		queryCtx.latestCursor = Math.max(queryCtx.latestCursor, context.messages.length);
		return stream;
	}

	// --- Tool-result tail with no active query ---
	// Two very different situations land here:
	//   * the user aborted and pi handed back the result that was already in
	//     flight — a genuine orphan; stay quiet so pi waits for a real prompt.
	//   * pi wants the turn CONTINUED. Overflow auto-compaction and auto-retry
	//     both strip the failed assistant message and call agent.continue(),
	//     which re-enters the provider with the tool result still at the tail.
	//     Answering that with an empty end_turn is what silently killed work
	//     after every mid-task compaction.
	// Codex compacts inline inside its turn loop (CompactionPhase::MidTurn, then
	// `continue`) and opencode re-derives "is there more to do" from history each
	// iteration, marking abort-abandoned tool parts explicitly; neither can hit
	// this because neither leaves the loop. pi does leave it, so the bridge has
	// to tell the two apart — and "activeQuery is null" cannot. The cause
	// recorded at teardown can.
	const lastMsg = context.messages[context.messages.length - 1];
	const isContinuation = isTurnContinuation(ctx(), lastMsg?.role);
	if (lastMsg?.role === "toolResult" && !isContinuation) {
		debug(`provider: orphaned tool result after abort, emitting end_turn`);
		if (sharedSession) sharedSession.cursor = context.messages.length;
		const c = ctx();  // capture current context for the microtask
		queueMicrotask(() => {
			c.resetTurnState(model);
			stream.push({ type: "done", reason: "stop", message: c.turnOutput });
			stream.end();
		});
		return stream;
	}

	// --- Fresh query ---

	// Fail-fast credential re-check (only for a fresh query — NEVER for
	// tool-result delivery of an in-flight query, handled above, where creds were
	// valid at start and failing mid-turn would break tool pairing). This bounds
	// the logout-visibility window from "next session boundary" to "first use":
	// if neither a direct Claude login nor the companion account pool exists,
	// re-upsert provider availability and fail with an actionable message.
	const missingAccount = missingClaudeAccountMessage();
	if (missingAccount) {
		const message = missingAccount;
		debug(`provider: pre-spawn credential check failed; failing fast: ${message}`);
		const errorOutput: AssistantMessage = {
			role: "assistant", content: [],
			api: model.api, provider: model.provider, model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "error", timestamp: Date.now(),
			errorMessage: message,
		};
		queueMicrotask(() => {
			stream.push({ type: "error", reason: "error", error: errorOutput });
			stream.end();
		});
		return stream;
	}

	// 1. Determine reentrancy and push parent context if needed.
	const isReentrant = ctx().activeQuery !== null;
	if (isReentrant) pushContext();
	debug(`provider: fresh query setup, isReentrant=${isReentrant}, stackDepth=${stackDepth()}`);

	// 2. Fresh child context — constructor already gave us clean Maps and empty
	//    arrays. For a reused top-level context, clear explicitly.
	ctx().currentPiStream = stream;
	ctx().pendingToolCalls.clear();
	ctx().pendingResults.clear();
	ctx().deferredUserMessages = [];
	ctx().resetTurnState(model);
	ctx().resetQueryToolTracking();
	ctx().latestCursor = 0;
	ctx().committedOutput = false;

	const router = resolveClaudeAccountRouter();
	const rotationOptions = options as BridgeStreamOptions | undefined;
	const rotationState: RotationRequestState = rotationOptions?.[ROTATION_STATE_KEY] ?? {
		excludedProfileIds: new Set<string>(),
		attempts: 0,
		contextRebuildAttempted: false,
	};
	let account: ClaudeAccountRoute | undefined;
	if (router) {
		const acquisition = acquireRequestAccount(router, model, options?.sessionId, [...rotationState.excludedProfileIds]);
		if (acquisition.status === "acquired") {
			account = acquisition.account;
			rotationState.attempts += 1;
		} else {
			const { message, resetAtMs, rateLimitType } = acquisition;
			if (ctx().turnOutput) {
				ctx().turnOutput.stopReason = "error";
				ctx().turnOutput.errorMessage = message;
				if (Number.isFinite(resetAtMs)) {
					Object.assign(ctx().turnOutput as AssistantMessage & Record<string, unknown>, { resetAtMs, rateLimitType });
				}
			}
			const errorOutput = ctx().turnOutput!;
			if (isReentrant) popContext();
			queueMicrotask(() => {
				stream.push({ type: "error", reason: "error", error: errorOutput });
				stream.end();
			});
			return stream;
		}
	}
	// The selected model is always the requested model: an account route never
	// substitutes one (see models.ts), so a Fable turn is Fable or an error.
	const queryModel = model;
	const attemptBuffer = account
		? new RetryEventBuffer(stream, () => ctx().markOutputCommitted())
		: undefined;
	if (attemptBuffer) ctx().currentPiStream = attemptBuffer as unknown as AssistantMessageEventStream;

	const bridgeConfig = loadConfig(cwd);
	const providerSettings = bridgeConfig.provider ?? {};
	ctx().showNarration = showNarrationEnabled(providerSettings.showNarration);
	// The names Pi's tools are offered under, fixed for the Pi session (tool-names.ts).
	const toolNaming: ToolNaming = sessionToolNamingFor(sessionToolNaming, providerSettings.bareToolNames);
	if (sessionToolNaming === undefined) {
		setSessionToolNaming(toolNaming);
		debug(`provider: this session offers Pi's tools under ${toolNaming} names`);
	}
	const { mcpTools, customToolNameToSdk, customToolNameToPi } = resolveMcpTools(context, undefined, toolNaming);
	const promptBlocks = extractUserPromptBlocks(context.messages);
	let promptText = extractUserPrompt(context.messages) ?? "";

	// A continuation has no new user message to send: its tool-result tail stays
	// in the imported history (dropTrailing=0 below) so every tool_use keeps its
	// real result, and this instruction is what restarts sampling.
	if (isContinuation && !promptText && !promptBlocks) {
		debug("provider: continuation after compaction/retry, resuming from tool-result tail");
		promptText = CONTINUATION_PROMPT;
	}

	// Guard: empty prompt means the last context message isn't a user message.
	// This should never happen with the state stack fix — dump diagnostics if it does.
	if (!promptText && !promptBlocks) {
		diagDump("empty_prompt", {
			contextLength: context.messages.length,
			lastMsgRole: lastMsg?.role,
			isReentrant,
			stackDepth: stackDepth(),
			activeQueryExists: ctx().activeQuery !== null,
			sharedSession: sharedSession ? { sessionId: sharedSession.sessionId.slice(0, 8), cursor: sharedSession.cursor } : null,
			messageRoles: context.messages.map((m, i) => `[${i}]${m.role}`).join(" "),
		});
		// Recover: use a continuation prompt so the SDK doesn't send an empty text block
		promptText = "[continue]";
	}

	const mcpServers = buildMcpServers(mcpTools, ctx(), customToolNameToPi, toolNaming);
	// Whether to expose the Claude account's claude.ai cloud MCP connectors
	// (Gmail/Calendar/Drive). Enabled via env or config; drives setting-sources,
	// tool isolation, and the ENABLE_CLAUDEAI_MCP_SERVERS child-env gate below.
	const enableCloudMcp = connectorsEnabledFor(bridgeConfig);
	// Connector WRITE control: read-only by default (writes denied); the one-shot
	// approved-write executor sets CLAUDE_BRIDGE_CONNECTOR_WRITE=allow / config.
	const connectorWriteMode = connectorWriteModeFor(bridgeConfig);
	// Declare the account's connected connectors explicitly so `alwaysLoad` can
	// hold startup until they attach — otherwise the turn-1 manifest is built
	// before the CLI has fetched them (vstack#832).
	const connectorServers = enableCloudMcp ? connectorServersSnapshot(account?.configDir) : {};
	const appendSystemPrompt = providerSettings.appendSystemPrompt !== false;
	const agentsAppend = appendSystemPrompt ? extractAgentsAppend() : undefined;
	const memoryAppend = appendSystemPrompt ? extractMemoryBlock(context.systemPrompt) : undefined;
	const skillsAppend = appendSystemPrompt ? extractSkillsBlock(context.systemPrompt, toolNaming) : undefined;
	// Pi's per-tool notes and rules, the ones it renders for every other model (tool-guidance.ts).
	const toolGuidance = appendSystemPrompt ? buildToolGuidanceAppend(context.systemPrompt, customToolNameToSdk, toolNaming) : undefined;
	if (toolGuidance && (toolGuidance.droppedTools.length > 0 || toolGuidance.droppedRules.length > 0)) {
		debug(`provider: tool guidance forwards ${toolGuidance.tools.length} tools and ${toolGuidance.rules} rules; left out tools [${toolGuidance.droppedTools.join(", ")}], ${toolGuidance.droppedRules.length} rules`);
	}
	const promptContextAppend = buildPromptContextAppend(context.systemPrompt, cwd, bridgeConfig.promptContext ?? {});
	const appendParts = [agentsAppend, memoryAppend, skillsAppend, toolGuidance?.text, promptContextAppend.text].filter((part): part is string => Boolean(part));
	const systemPromptAppend = appendParts.length > 0 ? appendParts.join("\n\n") : undefined;

	// Setting sources. With appendSystemPrompt=true (default) the option is
	// omitted, which the SDK resolves to the CLI default (user, project, and
	// local settings plus CLAUDE.md/AGENTS.md discovery), not isolation: the
	// CLI's own AGENTS.md loader is limited by nativeInstructionSettings below
	// instead. If users turn appendSystemPrompt off, user/project settings load
	// with --strict-mcp-config so Claude Code ignores auto-discovered
	// filesystem MCP servers while Pi owns tool execution. With claude.ai cloud
	// MCP connectors enabled the source set is passed by name (configurable).
	const settingSources: SettingSource[] | undefined = enableCloudMcp
		? (providerSettings.settingSources ?? ["user", "project", "local"])
		: appendSystemPrompt
			? undefined
			: providerSettings.settingSources ?? ["user", "project"];
	const strictMcpConfigEnabled = !appendSystemPrompt && providerSettings.strictMcpConfig !== false;
	const claudeExecutable = resolveClaudeExecutable(providerSettings.pathToClaudeCodeExecutable);
	const claudeExecutablePreflight = claudeExecutable ? preflightClaudeExecutable(claudeExecutable, cwd) : undefined;
	const { sessionId: resumeSessionId, appendUpdate: syncedAppendUpdate, nativeInstructions, rendersSnapshot } = syncSharedSession(
		context.messages,
		cwd,
		customToolNameToSdk,
		queryModel.id,
		accountSessionScope(account),
		isContinuation ? 0 : trailingUserCount(context.messages),
		systemPromptAppend,
	);
	// A launch that records a new system prompt starts on a young sibling's
	// recorded append when that is the cached one and only small part diffs
	// separate it from the current text; the diff rides in this prompt below
	// (snapshot-reuse.ts).
	let appendUpdate = syncedAppendUpdate;
	let snapshotAppend = systemPromptAppend;
	if (rendersSnapshot && systemPromptAppend && !appendUpdate && snapshotReuseEnabled(providerSettings.snapshotReuse)) {
		const reuse = findSnapshotReuse({
			projectDir: getProjectDir(cwd, account?.configDir),
			current: systemPromptAppend,
			modelId: queryModel.id,
			toolNames: customToolNameToSdk.values(),
			...(resumeSessionId ? { excludeSessionIds: [resumeSessionId] } : {}),
		});
		if (reuse) {
			snapshotAppend = reuse.base;
			appendUpdate = reuse.update;
		}
	}
	// AGENTS.md, project memory, or a skill changed since the CLI recorded this
	// session's system prompt. The recorded prompt stays frozen (rewriting it
	// would invalidate the whole conversation's cache); the current text rides
	// in this prompt instead, the same way the CLI delivers environment updates.
	const initialBlocks: ContentBlockParam[] = promptBlocks ?? [{ type: "text", text: promptText }];
	if (appendUpdate) {
		initialBlocks.unshift({ type: "text", text: appendUpdate.block });
		debug(`provider: delivering the changed system-prompt append as a ${appendUpdate.mode} update (${appendUpdate.block.length} chars) in the prompt`);
	}
	// Held open for the whole query so a steer arriving mid-run can be written
	// straight into it (see the tool-result delivery path). consumeQuery closes
	// it at `result`, which is what ends the query.
	const inputChannel = createQueryInputChannel(initialBlocks);
	ctx().inputChannel = inputChannel;
	const prompt: AsyncIterable<SDKUserMessage> = inputChannel.stream;

	const effort = resolveRequestEffort(queryModel, options?.reasoning, providerSettings);
	const extraArgs = effortExtraArgs(effort);
	const childEnv = buildChildEnv(account, enableCloudMcp, toolNaming);
	const queryOptions: NonNullable<Parameters<typeof query>[0]["options"]> = {
		cwd,
		model: queryModel.id,
		env: childEnv,
		...connectorQueryOptions(enableCloudMcp, connectorWriteMode),
		permissionMode: "bypassPermissions",
		includePartialMessages: true,
		// Auto-memory is disabled on purpose. The SDK writes it to
		// <CLAUDE_CONFIG_DIR>/projects/<cwd>/memory/, and this bridge rotates
		// CLAUDE_CONFIG_DIR across subscription accounts -- so the same repo
		// accumulated a different, non-overlapping memory set per account, and
		// none of it was visible to Pi's non-Claude providers. Project memory is
		// owned by the model-agnostic unified-memory Pi extension instead, which
		// injects one shared directory for every model.
		settings: {
			...(providerSettings.fastMode ? { fastMode: true } : {}),
			autoMemoryEnabled: false,
			// The bridge forwards the AGENTS.md chain itself; the CLI's own loader
			// would attach the same files again (see agents-md.ts). A session that
			// already has them attached keeps the loader until its next full rebuild.
			...(nativeInstructions ? {} : nativeInstructionSettings(appendSystemPrompt)),
		},
		// Every pi turn is a fresh CLI process, and with `append` set the CLI's
		// default is to re-render the claude_code preset on every launch. The
		// preset carries per-launch state (the git status snapshot, tool
		// descriptions), so in a repository where files change between turns the
		// system prompt differed on almost every resume and the API re-wrote the
		// whole conversation behind it: 58% of new-turn first responses on Fable
		// 5.1 read only the ~15k static prefix and re-cached everything after it
		// (2026-09-16 audit of 7,324 turns). Recording the prompt once and
		// replaying it verbatim on every later request keeps the prefix stable;
		// the appended AGENTS.md/skills text is then frozen until compaction,
		// which is also how the CLI treats CLAUDE.md. (`snapshot` is forwarded by
		// the SDK as the initialize request's `systemPromptSnapshot`.)
		systemPrompt: {
			type: "preset", preset: "claude_code",
			append: snapshotAppend ? snapshotAppend : undefined,
			snapshot: true,
		},
		extraArgs,
		...(strictMcpConfigEnabled ? { strictMcpConfig: true } : {}),
		...(effort ? { effort } : {}),
		...(settingSources ? { settingSources } : {}),
		...(mcpServers || Object.keys(connectorServers).length > 0
			? { mcpServers: { ...(mcpServers ?? {}), ...connectorServers } as NonNullable<Parameters<typeof query>[0]["options"]>["mcpServers"] }
			: {}),
		...(resumeSessionId ? { resume: resumeSessionId } : {}),
		...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
		spawnClaudeCodeProcess: spawnClaudeCodeWithDiagnostics,
		...makeCliDebugOptions("provider"),
	};

	// A side question asked while no child is running resumes this session with
	// exactly these options, so it hits the same prompt cache (side-question.ts).
	// Subagent queries are not the conversation the user is looking at.
	if (stackDepth() === 0) {
		const sideOptions = queryOptions;
		recordSideQuestionBase({
			model: queryModel.id,
			cwd,
			claudeConfigDir: account?.configDir,
			buildOptions: () => {
				const { debug: _debug, debugFile: _debugFile, stderr: _stderr, resume: _resume, ...rest } = sideOptions;
				// Fresh in-process servers: the declarations must match this turn, and a
				// side question never calls a tool, so the handlers are never reached.
				const piServers = buildMcpServers(mcpTools, new QueryContext(), new Map(), toolNaming);
				return {
					...rest,
					...(piServers || Object.keys(connectorServers).length > 0
						? { mcpServers: { ...(piServers ?? {}), ...connectorServers } as NonNullable<Parameters<typeof query>[0]["options"]>["mcpServers"] }
						: {}),
					...makeCliDebugOptions("side-question"),
				};
			},
		});
	}

	debug("provider: fresh query",
		`model=${queryModel.id} requested=${model.id} msgs=${context.messages.length} tools=${mcpTools.length}`,
		`resume=${resumeSessionId?.slice(0, 8) ?? "none"} effort=${effort ?? "default"} account=${account?.label ?? "legacy"}`,
		`appendSys=${appendSystemPrompt} promptCtx=${promptContextAppend.labels.join(",") || "none"} strictMcp=${strictMcpConfigEnabled} fastMode=${providerSettings.fastMode === true} connectors=${enableCloudMcp}`,
		`claudeExec=${claudeExecutablePreflight ? `${claudeExecutablePreflight.fileType}:${claudeExecutablePreflight.path}` : "sdk-default"}`,
		`prompt=${promptText.slice(0, 60)}${promptBlocks ? " [+images]" : ""}`);

	// 3. Start SDK query and claim it for this context
	let wasAborted = false;
	let streamIdleTimedOut = false;
	let retryRequested = false;
	let retryFailure: ClaudeAttemptFailure | undefined;
	keepWarm.noteActivity();
	const sdkQuery = sdkQueryFactory({ prompt, options: queryOptions });
	ctx().beginQuerySettlement();
	ctx().activeQuery = sdkQuery;

	// 4. Capture context for abort handling (must be AFTER pushContext)
	const abortCtx = ctx();
	let accountFailureRecorded = false;
	// The SDK types a model-scoped weekly limit ("You've reached your Fable
	// limit") as a plain `seven_day` window, so the router installed an
	// account-wide block from the event. Re-record it model-scoped once the
	// message text names the family; the router drops the mis-scoped twin.
	const rescopeModelFamilyLimit = (failure: ClaudeAttemptFailure): void => {
		if (!account || !router || failure.kind !== "rate-limit") return;
		const family = modelFamilyFromLimitMessage(failure.message);
		if (!family) return;
		const info = failure.rateLimitInfo ?? {};
		const typed = String(info.rateLimitType ?? info.rate_limit_type ?? "").toLowerCase();
		if (typed.includes(family)) return;
		debug(`provider: rescoping ${typed || "untyped"} limit on ${account.label} to model:${family}`);
		const rescoped = { ...info, rateLimitType: `seven_day_${family}`, limitMessage: failure.message };
		router.recordRateLimit(account.profileId, rescoped, queryModel.id);
		failure.rateLimitInfo = rescoped;
	};
	const recordAttemptFailure = (failure: ClaudeAttemptFailure): void => {
		if (
			accountFailureRecorded || !account || !router || !failure.kind ||
			failure.rateLimitInfo || wasAborted || options?.signal?.aborted
		) return;
		router.recordFailure(account.profileId, failure.kind, queryModel.id);
		accountFailureRecorded = true;
	};

	const requestAbort = () => {
		// interrupt() asks the CLI to stop gracefully; close() kills it immediately.
		// Both are needed — interrupt alone lets the current API call finish.
		void sdkQuery.interrupt().catch(() => {});
		try { sdkQuery.close(); } catch {}
	};
	const streamIdleTimeoutMs = streamIdleTimeoutMsFromEnv();
	const streamIdleWatchdog = streamIdleTimeoutMs > 0
		? createStreamIdleWatchdog({
			getState: () => ({
				activeQuery: abortCtx.activeQuery,
				currentPiStream: abortCtx.currentPiStream,
				turnOutput: abortCtx.turnOutput,
				childExecutedToolPending: [...abortCtx.connectorCallAudit.values()].some((call) => !call.recorded)
					|| [...abortCtx.childResolvedCalls.values()].some((call) => !call.recorded),
			}),
			onTimeout: ({ idleMs, timeoutMs }) => {
				if (streamIdleTimedOut || wasAborted || options?.signal?.aborted || abortCtx.activeQuery !== sdkQuery) return;
				streamIdleTimedOut = true;
				abortCtx.deferredUserMessages = [];
				if (sharedSession) setSharedSession({ ...sharedSession, needsRebuild: true, forceRotate: true, rebuildReason: "stream-idle-timeout" });
				const errorMessage = buildStreamIdleTimeoutErrorMessage(timeoutMs);
				debug("provider: stream idle timeout", `model=${queryModel.id}`, `timeout=${timeoutMs}`, `idle=${idleMs}`);
				const idleFailure = { kind: "network" as const, message: errorMessage };
				recordAttemptFailure(idleFailure);
				if (account && router && !abortCtx.committedOutput) {
					rotationState.excludedProfileIds.add(account.profileId);
					retryRequested = true;
					retryFailure = { kind: "network", message: errorMessage };
					attemptBuffer?.discard();
					abortCtx.currentPiStream = null;
					requestAbort();
					return;
				}
				abortCtx.handledTerminalError = true;
				releaseHeldThinking(abortCtx);
				emitRateLimitEvent({
					idleMs,
					model: queryModel.id,
					provider: queryModel.provider,
					rateLimitType: "stream_idle",
					reason: "Claude Code stream idle timeout",
					retryAfterMs: STREAM_IDLE_BACKOFF_HINT_MS,
					source: "claude-bridge",
					status: "rejected",
					timeoutMs,
				});
				piUI?.notify(`${RATE_LIMIT_TOKEN} Claude stream idle timeout after ${formatDurationShort(timeoutMs)} — retrying via rate-limit backoff`, "warning");
				if (abortCtx.turnOutput) {
					abortCtx.turnOutput.stopReason = "error";
					abortCtx.turnOutput.errorMessage = errorMessage;
					Object.assign(abortCtx.turnOutput as AssistantMessage & Record<string, unknown>, {
						rateLimitType: "stream_idle",
						retryAfterMs: STREAM_IDLE_BACKOFF_HINT_MS,
						streamIdleTimeoutMs: timeoutMs,
					});
				}
				abortCtx.currentPiStream?.push({ type: "error", reason: "error", error: abortCtx.turnOutput! });
				abortCtx.currentPiStream?.end();
				abortCtx.currentPiStream = null;
				requestAbort();
			},
			timeoutMs: streamIdleTimeoutMs,
		})
		: null;
	if (streamIdleWatchdog) {
		activeStreamIdleWatchdogs.set(abortCtx, streamIdleWatchdog);
		streamIdleWatchdog.refresh();
	}
	const onAbort = () => {
		wasAborted = true;
		abortCtx.abortRequested = true;
		// Prevent stale deferred messages from being replayed by parent on pop
		abortCtx.deferredUserMessages = [];
		reportToolResultMismatch(abortCtx, "abort", cwd, {
			expectedInterruption: true,
			forceRotate: true,
		});
		const drained = drainPendingToolCalls(abortCtx, "abort");
		if (drained > 0) debug(`provider: abort drained ${drained} waiting MCP handler(s) as errors`);
		abortCtx.pendingResults.clear();
		requestAbort();
	};
	if (options?.signal) {
		if (options.signal.aborted) onAbort();
		else options.signal.addEventListener("abort", onAbort, { once: true });
	}

	const requestContextRebuild = (failure: ClaudeAttemptFailure): boolean => {
		const eligible = Boolean(
			isClaudeContextLengthFailure(failure.message) &&
			!rotationState.contextRebuildAttempted &&
			sharedSession &&
			attemptBuffer &&
			!abortCtx.committedOutput &&
			!wasAborted &&
			!options?.signal?.aborted,
		);
		if (!eligible || !sharedSession) return false;
		rotationState.contextRebuildAttempted = true;
		setSharedSession({ ...sharedSession, needsRebuild: true, rebuildReason: "context-length" });
		retryRequested = true;
		retryFailure = failure;
		attemptBuffer?.discard();
		abortCtx.currentPiStream = null;
		debug(`provider: rebuilding stale Claude session after context rejection, session=${sharedSession.sessionId.slice(0, 8)}`);
		return true;
	};

	const requestRotation = (failure: ClaudeAttemptFailure): boolean => {
		recordAttemptFailure(failure);
		const eligible = Boolean(account && router && failure.kind && !abortCtx.committedOutput && !wasAborted && !options?.signal?.aborted && rotationState.attempts < 16);
		debug("provider: account rotation decision", JSON.stringify({
			eligible,
			account: account?.label,
			kind: failure.kind,
			committedOutput: abortCtx.committedOutput,
			wasAborted,
			signalAborted: options?.signal?.aborted === true,
			attempts: rotationState.attempts,
		}));
		if (!eligible || !account || !router || !failure.kind) return false;
		rotationState.excludedProfileIds.add(account.profileId);
		retryRequested = true;
		retryFailure = failure;
		attemptBuffer?.discard();
		abortCtx.currentPiStream = null;
		debug(`provider: rotating account after ${failure.kind}, from=${account.label}, attempt=${rotationState.attempts}`);
		return true;
	};

	const surfaceFailure = (failure: ClaudeAttemptFailure, aborted = false): void => {
		attemptBuffer?.commit();
		releaseHeldThinking(abortCtx);
		let surfacedMessage = failure.message;
		const info = failure.rateLimitInfo;
		const resetAt = info ? rateLimitResetFromInfo(info) : undefined;
		const resetAtMs = info ? rateLimitResetMs(info) : undefined;
		if (info) {
			emitRateLimitEvent({
				model: queryModel.id, provider: queryModel.provider, rateLimitType: rateLimitTypeFromInfo(info),
				reason: failure.message, resetAt,
				...(Number.isFinite(resetAtMs) ? { resetAtMs } : {}),
				source: "claude-bridge", status: "rejected",
			});
			piUI?.notify(`${RATE_LIMIT_TOKEN} Claude ${failure.message} — resets ${formatResetTimestamp(resetAtMs ?? resetAt)}`, "warning");
		}
		// A managed-account rejection after the replay boundary cannot be replayed
		// here, but Pi's own auto-retry can continue the turn (strip the failed
		// assistant message, agent.continue()) if the error reads as retryable.
		// That holds for every failure that belongs to the ACCOUNT rather than
		// the request: a usage limit, a payment past due, a sign-in that expired.
		// Reserve the next account first so that retry lands on it; with no other
		// account the message stays terminal and Pi waits for the user.
		const accountFailure = failure.kind === "rate-limit" || failure.kind === "billing" || failure.kind === "auth";
		const resumable = accountFailure && !aborted && !wasAborted && !options?.signal?.aborted
			&& Boolean(account && router) && abortCtx.committedOutput;
		if (resumable && account && router) {
			const next = reserveAutoResumeAccount(router, account, queryModel.id, options?.sessionId);
			const what = failure.kind === "rate-limit" ? "hit a Claude limit" : failure.kind === "billing" ? "was refused for a payment problem" : "lost its sign-in";
			if (next) {
				if (failure.kind === "rate-limit") {
					const limitType = info ? rateLimitTypeFromInfo(info) : undefined;
					surfacedMessage = formatAutoResumeRateLimitMessage({
						accountLabel: account.label,
						nextAccountLabel: next.label,
						rateLimitType: typeof limitType === "string" ? limitType : undefined,
						resetAt: resetAtMs ?? resetAt,
						detail: failure.message,
					});
				} else {
					surfacedMessage = formatAutoResumeAccountFailureMessage({
						accountLabel: account.label,
						nextAccountLabel: next.label,
						kind: failure.kind as "billing" | "auth",
						detail: failure.message,
					});
				}
				debug(`provider: post-output ${failure.kind} on ${account.label}; surfaced as Pi-retryable, next=${next.label}`);
				piUI?.notify(`${RATE_LIMIT_TOKEN} ${account.label} ${what} mid-turn; Pi auto-retry resumes on ${next.label}.`, failure.kind === "rate-limit" ? "info" : "warning");
			} else {
				debug(`provider: post-output ${failure.kind} on ${account.label} with no other account; surfaced as terminal`);
				piUI?.notify(`${RATE_LIMIT_TOKEN} ${account.label} ${what} mid-turn and no other account is available; send a prompt to resume once one recovers.`, "warning");
			}
		}
		if (abortCtx.turnOutput) {
			abortCtx.turnOutput.stopReason = aborted ? "aborted" : "error";
			abortCtx.turnOutput.errorMessage = surfacedMessage;
		}
		abortCtx.currentPiStream?.push({ type: "error", reason: aborted ? "aborted" : "error", error: abortCtx.turnOutput! });
		abortCtx.currentPiStream?.end();
		abortCtx.currentPiStream = null;
	};

	// Background consumer — runs until this account attempt ends. Before any
	// visible output, a classified failure is replayed once on each remaining
	// profile. After output/tool use, replay is forbidden.
	// The handlers below use the captured abortCtx, never the live ctx(): a
	// parent query can finish while a reentrant child context is pushed.
	consumeQuery(sdkQuery, customToolNameToPi, queryModel, bridgeConfig, () => wasAborted, account, router, inputChannel, isReentrant ? undefined : { routerSessionId: options?.sessionId })
		.then(async ({ capturedSessionId, failure }) => {
			debug(`provider: consumeQuery completed, stopReason=${abortCtx.turnOutput?.stopReason}, failure=${failure?.kind ?? "none"}, aborted=${wasAborted}`);
			if (abortCtx.compactionRestartRequested) {
				debug("provider: query discarded for compaction restart; the re-run owns the turn");
				return;
			}
			if (streamIdleTimedOut) {
				abortCtx.deferredUserMessages = [];
				debug(`provider: stream idle timeout ${retryRequested ? "queued account rotation" : "already surfaced"}`);
				return;
			}

			if (wasAborted || options?.signal?.aborted) {
				if (sharedSession) setSharedSession({ ...sharedSession, needsRebuild: true, forceRotate: true, rebuildReason: "abort" });
				abortCtx.deferredUserMessages = [];
				debug(`provider: abort detected, marked sharedSession needsRebuild + forceRotate`);
				surfaceFailure({ message: "Operation aborted" }, true);
				return;
			}

			if (failure) {
				rescopeModelFamilyLimit(failure);
				if (requestContextRebuild(failure)) return;
				if (requestRotation(failure)) return;
				surfaceFailure(failure);
				return;
			}

			const completedSessionId = capturedSessionId ?? sharedSession?.sessionId;
			if (completedSessionId) {
				const cursor = Math.max(context.messages.length, abortCtx.latestCursor, sharedSession?.cursor ?? 0);
				debug(`provider: query done, session=${completedSessionId.slice(0, 8)}, cursor=${cursor}, account=${account?.label ?? "legacy"}`);
				// A clean start had no sharedSession to carry its sync audit; attach it now
				// so the persisted entry for this turn records `path: "clean"`.
				const cleanStartAudit = sharedSession?.lastSync ? undefined : takePendingCleanStartAudit();
				setSharedSession({
					...(sharedSession ?? {} as any),
					sessionId: completedSessionId,
					cursor,
					cwd,
					...accountSessionScope(account),
					...(cleanStartAudit ? { lastSync: cleanStartAudit } : {}),
					// A substitution in the query's last rounds: the next prompt must not
					// resume the swapped session. noteModelSubstitution already marked an
					// existing shared session; the first query of a pi session had none.
					...(abortCtx.pendingModelSubstitution ? { needsRebuild: true, forceRotate: true, rebuildReason: "model-substitution" } : {}),
				});
			}
			// The model has now received this turn's system-prompt update. Until
			// here it stays unconfirmed, so an aborted or failed attempt re-reads
			// the transcript for what the CLI actually sent.
			if (appendUpdate) confirmAppendUpdate(appendUpdate);
			if (account && router) router.recordSuccess(account.profileId, options?.sessionId);

			try {
				while (abortCtx.deferredUserMessages.length > 0 && !isReentrant && !wasAborted) {
					const deferredPrompt = abortCtx.deferredUserMessages.shift()!;
					const deferredText = deferredUserPromptText(deferredPrompt);
					const steerPrompt = deferredUserPromptToSdkInput(deferredPrompt);
					const hasDeferredImages = typeof deferredPrompt !== "string" && deferredPrompt.blocks !== null;
					debug(
						`provider: replaying deferred user message: ${deferredText.slice(0, 60)}${hasDeferredImages ? " [+images]" : ""}`,
					);
					abortCtx.resetTurnState(model);
					abortCtx.resetToolTracking();

					const resumeId = sharedSession?.sessionId;
					if (!resumeId) {
						debug(`WARNING: no session to resume for deferred message, dropping`);
						break;
					}

					const contOptions = { ...queryOptions, resume: resumeId, ...makeCliDebugOptions("continuation") };
					const contQuery = sdkQueryFactory({ prompt: steerPrompt, options: contOptions });
					abortCtx.activeQuery = contQuery;
					debug(
						`provider: continuation query, model=${queryModel.id}, resume=${resumeId.slice(0, 8)}, account=${account?.label ?? "legacy"}, prompt=${deferredText.slice(0, 60)}${hasDeferredImages ? " [+images]" : ""}`,
					);

					try {
						const continuation = await consumeQuery(contQuery, customToolNameToPi, queryModel, bridgeConfig, () => wasAborted, account, router, undefined, isReentrant ? undefined : { routerSessionId: options?.sessionId });
						if (abortCtx.compactionRestartRequested) break;
						if (continuation.failure) {
							recordAttemptFailure(continuation.failure);
							surfaceFailure(continuation.failure);
							break;
						}
						const sid = continuation.capturedSessionId ?? sharedSession?.sessionId;
						if (sid) setSharedSession({ ...(sharedSession ?? {} as any), sessionId: sid, cursor: sharedSession?.cursor ?? 0, cwd, ...accountSessionScope(account) });
					} catch (contError) {
						debug(`provider: continuation query error:`, contError);
						if (abortCtx.compactionRestartRequested) break;
						const continuationFailure = { kind: classifyClaudeFailure(contError), message: contError instanceof Error ? contError.message : String(contError) };
						recordAttemptFailure(continuationFailure);
						surfaceFailure(continuationFailure);
						break;
					} finally {
						contQuery.close();
					}
				}
			} finally {
				// Guarantees restoration even if contQuery() throws synchronously.
				abortCtx.activeQuery = sdkQuery;
			}

			if (abortCtx.compactionRestartRequested) return;
			finalizeCurrentStream(abortCtx.turnOutput?.stopReason, abortCtx);
		})
		.catch((error) => {
			debug(`provider: query error, model=${queryModel.id}, aborted=${Boolean(options?.signal?.aborted)}, error=`, error);
			if (abortCtx.compactionRestartRequested) {
				debug("provider: query error after compaction restart ignored; the re-run owns the turn");
				return;
			}
			const suppressDuplicateError = abortCtx.handledTerminalError || (streamIdleTimedOut && !retryRequested);
			if ((wasAborted || options?.signal?.aborted) && sharedSession) {
				setSharedSession({ ...sharedSession, needsRebuild: true, forceRotate: true, rebuildReason: "abort-error" });
			}
			abortCtx.deferredUserMessages = [];
			if (suppressDuplicateError || retryRequested) {
				debug("provider: suppressing duplicate query error after terminal handling");
				return;
			}
			const captured = attachedAttemptFailure<ClaudeAttemptFailure>(error);
			const message = error instanceof Error ? error.message : String(error);
			const failure: ClaudeAttemptFailure = {
				kind: captured?.kind ?? (isUsageLimitMessage(message) ? "rate-limit" : classifyClaudeFailure(error)),
				message,
				...(captured?.rateLimitInfo ? { rateLimitInfo: captured.rateLimitInfo } : {}),
			};
			rescopeModelFamilyLimit(failure);
			if (requestContextRebuild(failure)) return;
			if (requestRotation(failure)) return;
			if (!wasAborted && !options?.signal?.aborted) setSharedSession(null);
			surfaceFailure(failure, Boolean(options?.signal?.aborted));
		})
		.finally(() => {
			streamIdleWatchdog?.dispose();
			activeStreamIdleWatchdogs.delete(abortCtx);
			if (options?.signal) options.signal.removeEventListener("abort", onAbort);
			const cause = toolCallDrainCause({ wasAborted, signalAborted: options?.signal?.aborted, compactionRestart: abortCtx.compactionRestartRequested, modelSubstitutionRestart: abortCtx.modelSubstitutionRestartRequested, streamIdleTimedOut });
			try {
				teardownQuery(abortCtx, sdkQuery, cause, cwd, isReentrant);
				// The first query of a fresh pi session had no shared session when pi
				// compacted under it (or Claude Code substituted its model). Record its
				// child session as one due for that rebuild, so the re-run rebuilds with
				// that reason and can carry the recorded prompt from the child's jsonl.
				// Without a captured session id the re-run takes the plain first-turn
				// rebuild instead.
				const restartRebuildReason = cause === "model-substitution-restart" ? "model-substitution"
					: cause === "compaction-restart" ? abortCtx.pendingHistoryRewrite
					: null;
				if (restartRebuildReason && !sharedSession && abortCtx.childSessionId) {
					debug(`provider: ${cause} recorded child session ${abortCtx.childSessionId.slice(0, 8)} for ${restartRebuildReason} rebuild`);
					setSharedSession({
						sessionId: abortCtx.childSessionId,
						cursor: 0,
						cwd,
						...accountSessionScope(account),
						needsRebuild: true,
						rebuildReason: restartRebuildReason,
						forceRotate: true,
					});
				}
			} finally {
				abortCtx.markQuerySettled();
				sdkQuery.close();
			}
		})
		.then(async () => {
			if (!retryRequested || wasAborted || options?.signal?.aborted) return;
			debug(`provider: starting account retry after ${retryFailure?.kind ?? "failure"}; excluded=${[...rotationState.excludedProfileIds].join(",")}`);
			const retryStream = streamWithContext(model, context, {
				...(options ?? {}),
				[ROTATION_STATE_KEY]: rotationState,
			} as BridgeStreamOptions);
			try {
				for await (const event of retryStream) stream.push(event);
			} finally {
				stream.end();
			}
		})
		.catch((error) => {
			debug("provider: account retry pipeline failed:", error);
			if (abortCtx.turnOutput) {
				abortCtx.turnOutput.stopReason = "error";
				abortCtx.turnOutput.errorMessage = error instanceof Error ? error.message : String(error);
			}
			stream.push({ type: "error", reason: "error", error: abortCtx.turnOutput! });
			stream.end();
		});

	return stream;
}

function commandCwd(ctx: unknown): string {
	const value = (ctx as { cwd?: unknown })?.cwd;
	return typeof value === "string" && value.length > 0 ? value : process.cwd();
}

async function tryOpenExtensionManagerSettings(ctx: { ui: ExtensionUIContext }): Promise<boolean> {
	const host = globalThis as unknown as Record<PropertyKey, unknown>;
	const openQuickSettings = host[Symbol.for("vstack.pi.extension-manager.open-quick-settings")];
	if (typeof openQuickSettings !== "function") return false;
	try {
		await (openQuickSettings as (ctx: unknown, hint?: string) => Promise<void>)(ctx, "@vanillagreen/pi-claude-bridge");
		return true;
	} catch {
		return false;
	}
}

function showBridgeStatus(ctx: { ui: ExtensionUIContext; cwd?: string }): void {
	const config = loadConfig(commandCwd(ctx));
	ctx.ui.notify([
		`Pi Claude: ${config.enabled === false ? "disabled" : "enabled"}`,
		"Claude account billing settings are managed in Claude.",
	].join("\n"), "info");
}

// Read a credential file, treating any read error as "absent" — a missing or
// unreadable candidate must fall through to the next one, not abort resolution.
function readCredentialFile(path: string): string | undefined {
	try {
		return nodeReadFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

// Connector declarations for the query path (vstack#832), cached per credential
// scope. The inventory is one HTTPS round trip; doing it per TURN would add that
// latency to every message, and an account's connector set does not change
// mid-session. Keyed by CLAUDE_CONFIG_DIR because that is what selects the
// account — the org UUID in the request path is ignored, so two accounts on one
// host differ only by which credential directory was read.
//
// FAILS OPEN. If credentials or the inventory call fail we return no
// declarations and the turn proceeds exactly as it does today: connectors may
// race, which is the bug, but a network blip must not break the turn outright.
const connectorServerCache = new Map<string, Record<string, unknown>>();
const connectorServerPending = new Set<string>();

function connectorScopeKey(claudeConfigDir: string | undefined = process.env.CLAUDE_CONFIG_DIR): string {
	return claudeConfigDir?.trim() || "<default>";
}

function connectorCredentialEnv(claudeConfigDir: string | undefined = process.env.CLAUDE_CONFIG_DIR): NodeJS.ProcessEnv {
	const env = { ...process.env };
	if (claudeConfigDir?.trim()) env.CLAUDE_CONFIG_DIR = claudeConfigDir.trim();
	else delete env.CLAUDE_CONFIG_DIR;
	return env;
}

// Kick off the inventory fetch for the current credential scope. Fire and
// forget: the query path can only read a SYNCHRONOUS snapshot, because
// streamClaudeAgentSdk returns a stream and claims the SDK query handle in the
// same tick — there is no await boundary to hang a fetch on without
// restructuring abort handling.
//
// Primed at provider registration so the result is in hand well before the
// first turn (the call measured ~400ms against app startup). If a turn arrives
// first it declares nothing and behaves exactly as it does today — the race is
// back for that one turn, which is the bug, but never worse than the status quo.
//
// FAILS OPEN throughout: no credentials, a failed inventory, or a thrown call
// all resolve to "declare nothing" rather than breaking the turn.
export function primeConnectorServers(claudeConfigDir?: string): void {
	const key = connectorScopeKey(claudeConfigDir);
	if (connectorServerCache.has(key) || connectorServerPending.has(key)) return;
	connectorServerPending.add(key);
	void (async () => {
		try {
			const credentials = resolveClaudeOAuth(readCredentialFile, connectorCredentialEnv(claudeConfigDir));
			if (!credentials) {
				debug("connectors: no OAuth credentials; declaring none");
				connectorServerCache.set(key, {});
				return;
			}
			const inventory = await listAccountConnectors({ credentials });
			if (!inventory.ok) {
				debug(`connectors: inventory failed (${inventory.reason}); declaring none`);
				connectorServerCache.set(key, {});
				return;
			}
			const servers = connectorMcpServers(inventory);
			debug(`connectors: declaring ${Object.keys(servers).length} of ${inventory.connectors.length} installed`,
				Object.keys(servers).join(", ") || "none");
			connectorServerCache.set(key, servers);
			// Persist so the NEXT cold process has this synchronously. Priming always
			// loses the race against turn 1 in its own process; a cache written by an
			// earlier run is the only thing turn 1 can read in time (vstack#870).
			if (writeCachedConnectors(inventory.connectors, key)) {
				debug(`connectors: cached ${inventory.connectors.length} entries`);
			}
		} catch (error) {
			debug("connectors: declaration lookup threw; declaring none", error);
			connectorServerCache.set(key, {});
		} finally {
			connectorServerPending.delete(key);
		}
	})();
}

/** Synchronous snapshot for the query path; `{}` until priming resolves. */
function connectorServersSnapshot(claudeConfigDir?: string): Record<string, unknown> {
	const key = connectorScopeKey(claudeConfigDir);
	const ready = connectorServerCache.get(key);
	if (ready) return ready;
	// Always start (or continue) the live fetch — the cache is a head start, not
	// a replacement, and the refresh keeps the next process current.
	primeConnectorServers(claudeConfigDir);
	// Fall back to the previous run's inventory, read synchronously. This is the
	// only thing that can populate turn 1 of a cold process, because priming
	// cannot finish before the first query is built (vstack#870).
	const cached = readCachedConnectors(key);
	if (!cached) return {};
	const servers = connectorMcpServers({ ok: true, complete: true, connectors: cached });
	if (Object.keys(servers).length === 0) return {};
	debug(`connectors: turn-1 declarations from cache — ${Object.keys(servers).join(", ")}`);
	return servers;
}

// Deterministic connector enumeration for the host app (vstack#838). Reports the
// failure reason rather than an empty list, so "no connectors" and "could not
// check" stay distinguishable.
async function reportConnectorInventory(ctx: { ui: ExtensionUIContext; model?: Model<any>; sessionManager?: { getSessionId?: () => string } }): Promise<void> {
	const account = ctx.model
		? resolveClaudeAccountRouter()?.current(ctx.model.id, ctx.sessionManager?.getSessionId?.())
		: undefined;
	const credentials = resolveClaudeOAuth(readCredentialFile, connectorCredentialEnv(account?.configDir));
	if (!credentials) {
		ctx.ui.notify("Pi Claude: no Claude OAuth credentials found — cannot enumerate connectors.", "error");
		return;
	}
	const inventory = await listAccountConnectors({ credentials });
	if (!inventory.ok) {
		ctx.ui.notify(`Pi Claude: connector enumeration failed — ${inventory.reason}`, "error");
		return;
	}
	if (inventory.connectors.length === 0) {
		ctx.ui.notify("Pi Claude: this account has no connectors installed.", "info");
		return;
	}
	const names = inventory.connectors.map((c) => c.name).join(", ");
	ctx.ui.notify(`Pi Claude: ${inventory.connectors.length} connector(s) installed — ${names}`, "info");
}

function registerBridgeCommands(pi: ExtensionAPI): void {
	const guard = pi as unknown as Record<PropertyKey, unknown>;
	if (guard[COMMANDS_REGISTERED_KEY]) return;
	guard[COMMANDS_REGISTERED_KEY] = true;

	const openSettings = async (args: string, ctx: ExtensionCommandContext) => {
		if (args.trim()) {
			ctx.ui.notify("Unknown /pi-claude argument.", "warning");
		}
		if (await tryOpenExtensionManagerSettings(ctx)) return;
		showBridgeStatus(ctx);
	};
	const reportConnectors = async (_args: string, ctx: ExtensionCommandContext) =>
		reportConnectorInventory(ctx);
	for (const name of ["pi-claude", "claude-bridge"]) {
		pi.registerCommand(name, {
			description: name === "pi-claude"
				? "Open Pi Claude settings/status"
				: "Legacy alias for /pi-claude",
			handler: openSettings,
		});
		pi.registerCommand(`${name}:connectors`, {
			description: name === "pi-claude"
				? "List the Claude account's installed claude.ai connectors"
				: "Legacy alias for /pi-claude:connectors",
			handler: reportConnectors,
		});
	}
}

// pi /compact and session-tree navigation (rewind / fork-at-point /
// branch switch) both mutate pi's messages array out from under the
// bridge. syncSharedSession's REUSE check would otherwise see
// slice(cursor) === [] (or skip entries) and keep --resume'ing a CC
// session that no longer matches pi's history. /compact in particular
// triggers CC's autocompact-thrashing guard (issue #8). Force the next
// call down the REBUILD path so CC sees the current history.
export function markHistoryRewrite(event: string): void {
	if (ctx().activeQuery) {
		reportToolResultMismatch(ctx(), event, sharedSession?.cwd ?? process.cwd());
	}
	if (sharedSession) {
		debug(`${event}: marking needsRebuild on session ${sharedSession.sessionId.slice(0, 8)}`);
		setSharedSession({ ...sharedSession, needsRebuild: true, rebuildReason: event });
	} else if (ctx().activeQuery && stackDepth() === 0) {
		// First query of a fresh pi session: no shared session exists until it
		// completes, so the rewrite is recorded on the live query itself.
		debug(`${event}: marking needsRebuild on live query, child session ${ctx().childSessionId?.slice(0, 8) ?? "unknown"}`);
		ctx().pendingHistoryRewrite = event;
	}
}

// --- Extension registration ---

export default function (pi: ExtensionAPI) {
	setExtensionApi(pi);
	// Disable non-essential Claude Code traffic (update checks, MCP registry, telemetry)
	process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";

	const config = loadConfig(process.cwd());
	debug("loadConfig:", JSON.stringify(config));
	// Registered before the disabled early return: a bridge switched off by
	// claude-bridge.json is exactly when the settings editor has to show where
	// that value came from.
	registerExternalConfigResolver();
	registerBridgeCommands(pi);
	if (config.enabled === false) {
		debug("provider: disabled by configuration");
		return;
	}
	if (claimPrimaryInstance()) {
		const host = globalThis as Record<symbol, any>;
		host[CLAUDE_BRIDGE_ACCOUNT_HOST_SYMBOL] = BRIDGE_ACCOUNT_HOST;
		host[SIDE_QUESTION_HOST_SYMBOL] = SIDE_QUESTION_HOST;
	}

	// Reset shared (Claude) conversation state on pi session lifecycle events.
	// Registration tokens are managed separately by applyProviderRegistration
	// (load / session_start / pre-spawn) and releaseProviderTokens (shutdown), so
	// a mid-session credential flip is handled while token ownership is intact.
	const clearSession = (event: string) => {
		debug(`${event}: clearing session ${sharedSession?.sessionId?.slice(0, 8) ?? "none"}`);
		setSharedSession(null);
		setSessionToolNaming(undefined);
		clearSideQuestionBase();
		keepWarm.cancel();
		setLastTopLevelRequest(null);
	};

	pi.on("session_start", (event, ctx) => {
		recordProjectTrust(ctx);
		setPiUI(ctx.ui);
		if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
			clearSession(`session_start:${event.reason}`);
			resetPinnedToolDescriptions();
		}
		// Note: "fork" intentionally omitted from restoration. createBranchedSession
		// copies the parent's persisted bridge entries into the fork; restoring from
		// them would --resume the parent's Claude jsonl and leak conversation past the
		// fork point. Letting the first fork turn rebuild is the correct path.
		if (event.reason === "startup" || event.reason === "resume") restoreSharedSessionFromPi(ctx);
		// A session that already ran on the bridge keeps its tool names (tool-names.ts);
		// a fork inherits its parent's with the parent's entries.
		setSessionToolNaming(readPersistedToolNaming(ctx.sessionManager));
		// Live availability flip: re-evaluate credential presence every
		// session_start so login/logout since load is reflected without /reload.
		applyProviderRegistration(`session_start:${event.reason}`);
	});
	pi.on("session_shutdown", () => {
		cancelScheduledSessionPersistence();
		keepWarm.cancel();
		clearSession("session_shutdown");
		releaseProviderTokens("session_shutdown");
	});
	pi.on("message_end", (event, ctx) => {
		const message = (event as { message?: AssistantMessage }).message;
		if (message?.role === "assistant" && isClaudeProvider(message.provider)) schedulePersistSharedSession(ctx);
	});

	// Which messages a compaction summarizes is known only here; the summary
	// request that follows carries just the serialized text. See cached-summary.ts.
	pi.on("session_before_compact", async (event, ctx) => {
		const contextLength = piContextLength(ctx.sessionManager as unknown);
		const session = sharedSession;
		const summarized = event.preparation.messagesToSummarize;
		// Everything that can change is read here, before the digest's await. Pi
		// awaits this handler, so the note is in place when the summary request comes.
		const note = {
			reason: event.reason,
			isSplitTurn: event.preparation.isSplitTurn,
			boundary: describeBoundaryMessage(summarized[summarized.length - 1]),
			// Pi appends a turn's final assistant message after the provider
			// returns, so a cursor one short of Pi's context is still in sync.
			inSync: Boolean(session && !session.needsRebuild && contextLength !== undefined && session.cursor >= contextLength - 1),
			at: Date.now(),
		};
		debug(`session_before_compact: reason=${event.reason} split=${event.preparation.isSplitTurn} summarize=${summarized.length} contextLength=${contextLength ?? "?"} cursor=${session?.cursor ?? "none"}`);
		noteCompaction({ ...note, conversationDigest: await conversationDigestOf(summarized) });
	});
	pi.on("session_compact", () => markHistoryRewrite("session_compact"));
	pi.on("session_compact_failed", (event) => noteIdleCompactFailure(event));
	// Awaited by Pi before the message is expanded, queued, or started.
	pi.on("input", (event, ctx) => compactBeforeIdleReturn(event, ctx));
	pi.on("session_tree", () => markHistoryRewrite("session_tree"));

	// --- Provider ---
	//
	// Native registration (pi >=0.81): register unconditionally; the provider's
	// own auth check/resolve report whether Claude credentials exist, so pi
	// hides claude-bridge models while no account is connected and shows them
	// when one appears. session_start and pre-spawn re-upsert the provider to
	// force pi's availability recompute at those boundaries.
	//
	// applyProviderRegistration also claims the primary-instance token (first
	// load wins) and enforces the multi-instance guard: a non-primary subagent
	// reload always no-ops, so it never overwrites the parent's streamSimple nor
	// steals ownership. See PRIMARY_INSTANCE_KEY / ACTIVE_STREAM_SIMPLE_KEY.
	applyProviderRegistration("load");
}
