// Query state: QueryContext class + context stack.
//
// All per-query and per-turn mutable state lives here. Reentrant queries
// (subagents) push the parent context onto a stack and get a fresh instance.
// Adding a new field = one property on the class.
//
// Extracted from index.ts so tests can import without activating the extension.

import type { AssistantMessage, AssistantMessageEventStream, Model } from "@earendil-works/pi-ai";
import type { McpResult } from "./extract-tool-results.js";
import type { QueryInputChannel } from "./input-channel.js";
import type { DeferredUserPrompt } from "./user-prompt.js";
import type { ToolNaming } from "./tool-names.js";

/** See QueryContext.liveMcpServer. */
export interface LiveMcpServer {
	/** The server config handed to the SDK; `instance` is the live MCP server. */
	server: { instance: { registerTool: (...args: any[]) => unknown } };
	/** Pi tool names registered on the server. */
	toolNames: Set<string>;
	/** The query's tool list (shared with the side-question base). */
	tools: unknown[];
	/** SDK name → Pi name map the query's stream processing reads. */
	toolNameToPi: Map<string, string>;
}

export interface PendingToolCall {
	toolName: string;
	resolve: (result: McpResult) => void;
}

// Why pending MCP handlers were drained without a real tool result. A drained
// handler is waiting on a result pi will now never deliver, so the drain must
// resolve as an error — never as a successful result whose text merely says the
// turn died, which a consumer cannot tell apart from a tool that genuinely
// returned that string. The cause is carried because an abort, an idle timeout,
// and a plain end-with-stragglers are different things to act on.
// `compaction-restart` is the bridge discarding a live query on purpose because
// pi compacted its history mid tool loop (see requestCompactionRestart); pi
// still wants that turn continued, on the compacted history.
// `model-substitution-restart` is the same discard after Claude Code answered
// the query with another model than requested; the turn goes on in a fresh
// Claude session.
export type ToolCallDrainCause = "abort" | "stream-idle-timeout" | "compaction-restart" | "model-substitution-restart" | "query-end";

const DRAIN_CAUSE_TEXT: Record<ToolCallDrainCause, string> = {
	"abort": "the turn was aborted",
	"stream-idle-timeout": "the Claude Code stream went idle and the turn timed out",
	"compaction-restart": "pi compacted the conversation and the query was restarted on the compacted history",
	"model-substitution-restart": "Claude Code answered with a substituted model and the query was restarted on a fresh Claude session",
	"query-end": "the query ended",
};

export function interruptedToolCallResult(cause: ToolCallDrainCause): McpResult {
	return {
		content: [{ type: "text", text: `Claude bridge: ${DRAIN_CAUSE_TEXT[cause]} before this tool call's result was delivered. The call did not complete and produced no output.` }],
		isError: true,
	};
}

/**
 * Whether a provider call carrying a tool-result tail, with no active query, is
 * pi asking to CONTINUE an interrupted turn rather than handing back a result
 * the user's abort orphaned.
 *
 * pi runs `for (await agent.prompt(); await handlePostAgentRun(); ) continue()`,
 * and both overflow auto-compaction and auto-retry strip the failed assistant
 * message before continuing — so the continuation re-enters the provider with a
 * tool result at the tail, looking exactly like an abort orphan. Answering it
 * with an empty end_turn stops the work dead.
 *
 * Only an abort makes the tail meaningless, so that is what this excludes:
 * `abortRequested` covers the in-flight window before teardown, and the cause
 * recorded at teardown covers everything after. A `compaction-restart` teardown
 * is a continuation by definition: the bridge discarded the query so the same
 * turn could go on from pi's compacted history.
 */
export function isTurnContinuation(queryCtx: QueryContext, lastMsgRole: string | undefined): boolean {
	if (lastMsgRole !== "toolResult") return false;
	if (queryCtx.abortRequested) return false;
	return queryCtx.lastQueryEndCause !== "abort";
}

/**
 * Whether a steer pi handed over alongside this turn's tool results can go
 * straight into the child's live input stream.
 *
 * The waiting-handler requirement is the safety property: a pending handler
 * means the child is blocked on us, so another model turn is guaranteed to
 * exist to consume the message. Without one there may be no further turn, and
 * the steer belongs in the replay queue instead of in a run that is ending.
 */
export function canInjectSteer(queryCtx: QueryContext, lastMsgRole: string | undefined): boolean {
	return lastMsgRole === "user"
		&& queryCtx.inputChannel !== null
		&& !queryCtx.inputChannel.closed
		&& queryCtx.pendingToolCalls.size > 0
		&& !queryCtx.abortRequested;
}

// Precedence matches the forceRotate expression at the query-teardown site: an
// explicit abort (pi's signal or our own abort handler) outranks a deliberate
// restart (model substitution, then compaction: the substitution restart
// reuses the compaction discard, so both flags are set), which outranks a
// stream-idle timeout, which outranks a plain end with stragglers.
export function toolCallDrainCause(flags: { wasAborted?: boolean; signalAborted?: boolean; compactionRestart?: boolean; modelSubstitutionRestart?: boolean; streamIdleTimedOut?: boolean }): ToolCallDrainCause {
	if (flags.wasAborted || flags.signalAborted) return "abort";
	if (flags.modelSubstitutionRestart) return "model-substitution-restart";
	if (flags.compactionRestart) return "compaction-restart";
	if (flags.streamIdleTimedOut) return "stream-idle-timeout";
	return "query-end";
}

/** Resolves every handler still waiting on `queryCtx` with an error result naming
 *  `cause`, clears the map, and returns how many were drained. Scoped to the one
 *  context it is given — never touches a sibling or parent query's handlers. */
export function drainPendingToolCalls(queryCtx: QueryContext, cause: ToolCallDrainCause): number {
	const drained = queryCtx.pendingToolCalls.size;
	if (drained === 0) return 0;
	const result = interruptedToolCallResult(cause);
	for (const pending of queryCtx.pendingToolCalls.values()) pending.resolve(result);
	queryCtx.pendingToolCalls.clear();
	return drained;
}

/**
 * The result an MCP handler receives for a tool call Pi will never execute.
 *
 * A tool_use that reaches the bridge AFTER the Pi turn carrying its siblings
 * already ended (the model issued several calls in one message and the turn was
 * force-ended before the later blocks finished streaming) is recorded, claimable,
 * and yet never delivered to Pi — so no result can ever come back for it. Left
 * waiting, the handler blocks the child indefinitely with no error anywhere
 * (measured 2026-09-02: 47 minutes of silence until a manual abort). Failing it
 * with an explicit error lets the child continue and the model re-issue the
 * call on its next turn.
 */
export function undeliveredToolCallResult(toolName: string): McpResult {
	return {
		content: [{ type: "text", text: `Claude bridge: the ${toolName} call was not delivered to Pi because the Pi turn carrying it had already ended (a parallel tool call arrived after the turn boundary). The call did not run and produced no output. Re-issue it as a new call if the result is still needed.` }],
		isError: true,
	};
}

/**
 * True when `id` names a recorded tool call Pi cannot execute anymore: its Pi
 * turn is over (no live stream) and the call was never part of a `done` message
 * Pi received. A handler for such a call must fail fast instead of waiting.
 */
export function isUndeliverableToolCall(queryCtx: QueryContext, id: string | undefined): boolean {
	if (!id) return false;
	if (queryCtx.wasToolCallDeliveredToPi(id)) return false;
	// Flagged at record time (the tool_use arrived after its pi turn ended), or
	// no pi turn is live at all: either way pi has nothing to execute it in.
	return queryCtx.undeliverableToolCallIds.has(id) || queryCtx.currentPiStream === null;
}

/**
 * Resolve every waiting handler whose call Pi never received with an explicit
 * error. Runs after Pi delivered a turn's results: Pi hands back every result of
 * a turn in one provider call, so a handler still waiting for a call that was
 * not in Pi's `done` message is waiting for nothing. Returns the failed calls so
 * the caller can report them; never touches handlers whose call Pi did receive.
 */
export function failUndeliveredPendingToolCalls(queryCtx: QueryContext): Array<{ id: string; toolName: string }> {
	const failed: Array<{ id: string; toolName: string }> = [];
	for (const [id, pending] of [...queryCtx.pendingToolCalls.entries()]) {
		if (queryCtx.wasToolCallDeliveredToPi(id)) continue;
		queryCtx.pendingToolCalls.delete(id);
		failed.push({ id, toolName: pending.toolName });
		pending.resolve(undeliveredToolCallResult(pending.toolName));
	}
	return failed;
}

/** One connector call's audit state for the life of a query. `recorded` means an
 *  entry for it has already been appended (or attempted), so neither a re-yielded
 *  result nor the teardown flush can record it twice. */
export interface ConnectorCallAuditState {
	name: string;
	/** The child session that issued it, captured when the call was seen — a
	 *  continuation query gets a new one, and a call is audited against the session
	 *  that actually made it. */
	childSessionId?: string;
	recorded: boolean;
}

export interface TurnToolCallRecord {
	id: string;
	toolName: string;
	arguments: Record<string, unknown>;
	/** True once `arguments` holds the call's complete input: content_block_stop
	 *  parsed it, the SDK's completed assistant message carried it, or a forced
	 *  turn end sealed it. A record opened at content_block_start holds `{}` until
	 *  then, and a claim must never judge a call by it. */
	final: boolean;
}

export interface ClaimOptions {
	/** Maps a recorded (raw streamed) input into the form the handler received.
	 *  The SDK validates handler input with `z.object(shape)`, which strips
	 *  top-level keys the tool schema does not declare, so a model that adds one
	 *  (measured: `timeout` on mcpScript, whose schema says `timeoutMs`) makes the
	 *  raw record and the handler copy differ for a call that is otherwise the
	 *  same. Returns undefined when the recorded input does not validate. */
	normalizeRecorded?: (args: Record<string, unknown>) => Record<string, unknown> | undefined;
}

/** How long a handler waits for its call's arguments to finalize before it
 *  settles for the best claim available. Matches the tool-use grace period: it
 *  measures silence, re-arming while the child's stream is still delivering
 *  events, up to the same 90s backstop an incomplete tool block gets. */
export const TOOL_CLAIM_GRACE_MS = 1500;
export const TOOL_CLAIM_MAX_WAITS = 60;

export interface ClaimedToolCall {
	toolCallId?: string;
	match: "tool-args" | "tool-name" | "none";
	ambiguous: boolean;
	available: number;
	/** True when the claim went through the sole-same-name fallback even though
	 *  the recorded call had (different) arguments. Recorded args come from the
	 *  raw streamed input while the handler receives the MCP server's
	 *  schema-validated copy, so a benign divergence (stripped unknown key,
	 *  applied default) must not strand the call — but it is worth a diagnostic. */
	argsMismatch?: boolean;
	/** Recorded argument keys at claim time, before the handler's authoritative
	 *  copy replaces them. Present with `argsMismatch`. */
	recordedArgKeys?: string[];
	/** True when the claim had to wait for records to finalize. */
	waited?: boolean;
}

export interface ToolResultProgress {
	expectedIds: string[];
	deliveredIds: string[];
	resolvedIds: string[];
	waitingIds: string[];
	queuedIds: string[];
	unmatchedResultIds: string[];
	missingDeliveredIds: string[];
	unresolvedIds: string[];
	toolNames: Array<{ name: string; count: number }>;
	expectedCount: number;
	deliveredCount: number;
	resolvedCount: number;
	waitingCount: number;
	queuedCount: number;
	unmatchedResultCount: number;
}

function normalizeForCompare(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(normalizeForCompare);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const child = (value as Record<string, unknown>)[key];
			if (child !== undefined) out[key] = normalizeForCompare(child);
		}
		return out;
	}
	return value;
}

function argsKey(value: unknown): string {
	return JSON.stringify(normalizeForCompare(value ?? {}));
}

function sameArgs(left: unknown, right: unknown): boolean {
	return argsKey(left) === argsKey(right);
}

function hasRecordedArgs(args: Record<string, unknown> | undefined): boolean {
	return Object.keys(args ?? {}).length > 0;
}

function recordMatchesHandlerArgs(call: TurnToolCallRecord, args: Record<string, unknown>, options: ClaimOptions | undefined): boolean {
	if (sameArgs(call.arguments, args)) return true;
	const normalized = options?.normalizeRecorded?.(call.arguments);
	return normalized !== undefined && sameArgs(normalized, args);
}

function unique(values: Iterable<string | undefined>): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const value of values) {
		if (!value || seen.has(value)) continue;
		seen.add(value);
		out.push(value);
	}
	return out;
}

export class QueryContext {
	// Query-scoped (fully isolated per query)
	activeQuery: unknown | null = null;
	/** True from abort receipt until this query's teardown completes. A new user
	 *  prompt arriving in that narrow window must wait and retry, not be mistaken
	 *  for tool-result delivery to the dying query. */
	abortRequested = false;
	/** True once requestCompactionRestart discarded this query (for a compaction
	 *  or, with modelSubstitutionRestartRequested, a model substitution). Its
	 *  completion handlers then leave the shared session, the account router,
	 *  and pi's streams alone: the provider call that requested the restart owns
	 *  the turn from here and re-runs it after settlement. */
	compactionRestartRequested = false;
	/** A history rewrite (`session_compact` / `session_tree`) pi reported while
	 *  this query was live and before any shared session existed — the first
	 *  query of a fresh pi session has none until it completes. It stands in for
	 *  `sharedSession.needsRebuild` so the query is still restarted, and names
	 *  the rebuild reason of the session created at its teardown. */
	pendingHistoryRewrite: string | null = null;
	/** Claude Code answered this query with another model than requested (see
	 *  noteModelSubstitution). The next pi callback restarts the query on a fresh
	 *  Claude session instead of delivering into it; a query that ends first
	 *  hands it to the shared session so the next prompt rebuilds. */
	pendingModelSubstitution: { requested: string; reported: string } | null = null;
	/** True once this query was discarded for a model-substitution restart. Set
	 *  alongside compactionRestartRequested, whose discard it reuses; it only
	 *  names the drain cause and the rebuild reason. */
	modelSubstitutionRestartRequested = false;
	/** Why the last query on this context ended, recorded at teardown and read by
	 *  the next provider call that arrives with a tool-result tail and no active
	 *  query. Pi re-enters the provider that way for two very different reasons:
	 *  it aborted the turn (the result is a genuine orphan — stay quiet), or it
	 *  wants the turn CONTINUED after auto-compaction / auto-retry, both of which
	 *  strip the failed assistant message and call agent.continue(). Deciding
	 *  from a recorded cause rather than from "activeQuery is null" is what
	 *  keeps a continuation from being answered with an empty end_turn.
	 *  Codex (MidTurn inline compaction) and opencode (interrupted tool parts
	 *  marked in history) both carry this distinction explicitly too. */
	lastQueryEndCause: ToolCallDrainCause | null = null;
	/** This query's open user-input stream, when it has one. Live steers are
	 *  written here; consumeQuery closes it at `result`, which is also what ends
	 *  the query. Null for continuation queries, which use a one-shot prompt. */
	inputChannel: QueryInputChannel | null = null;
	/** This query's in-process MCP server (the one Claude calls Pi tools through),
	 *  the Pi tools registered on it, and the query's name maps. Tools Pi activates
	 *  during the query are registered on it live (live-tools.ts). */
	liveMcpServer: LiveMcpServer | null = null;
	/** The names this query offers Pi's tools under (tool-names.ts); a tool_use
	 *  reaches Pi only under exactly that spelling (child-resolved.ts). */
	toolNaming: ToolNaming = "prefixed";
	/** Notes Claude wrote for the user reach Pi as text instead of thinking
	 *  (narration.ts). Set per query from the config. */
	showNarration = false;
	/** Set while the child refetches its tool list after a live registration;
	 *  tool results are released to the child only after it settles. */
	toolListReady: Promise<void> | null = null;
	private querySettledPromise: Promise<void> = Promise.resolve();
	private resolveQuerySettled: (() => void) | null = null;
	currentPiStream: AssistantMessageEventStream | null = null;
	latestCursor = 0;
	pendingToolCalls = new Map<string, PendingToolCall>();
	pendingResults = new Map<string, McpResult>();
	turnToolCallIds: string[] = [];
	turnToolCalls: TurnToolCallRecord[] = [];
	/**
	 * id → Pi tool name for every tool call this QUERY recorded, across all child
	 * messages. Deliberately NOT cleared by resetToolTracking: per-message tracking
	 * resets at every message boundary, but `pendingResults` is query-scoped, so a
	 * result stranded there outlives the message that named it. Without this map a
	 * teardown report can only say "1 queued" with empty toolNames and 0/0
	 * counters — which is exactly the unactionable record the 2026-07-28 diag log
	 * showed. Bounded by the number of tool calls in one query.
	 */
	queryToolNames = new Map<string, string>();
	claimedToolCallIds = new Set<string>();
	/** MCP handlers waiting in claimToolCallWhenSettled; each re-checks its claim
	 *  whenever a tool-call record is added or finalized. */
	private toolRecordWaiters = new Set<() => void>();
	/**
	 * Tool-call ids Pi has actually been handed for execution — every toolCall
	 * block of a `done` message pushed to a Pi stream. Query-scoped and never
	 * cleared per message: a handler can be invoked for a call from the previous
	 * child message after the next one's boundary already reset per-message
	 * tracking, and the question "will Pi ever run this?" must still be answerable.
	 * Distinct from `deliveredToolResultIds`, which tracks results coming BACK.
	 */
	deliveredToPiToolCallIds = new Set<string>();
	/** Schema-validated MCP handler arguments keyed by tool_call id. These are the
	 *  only authoritative fallback for a streamed block whose input_json_delta is
	 *  still syntactically incomplete: unlike partial JSON, reaching the handler
	 *  proves the SDK accepted the full input against the tool schema. */
	authoritativeToolCallArgs = new Map<string, Record<string, unknown>>();
	/** Tool-call ids recorded from an assistant message AFTER the pi turn for that
	 *  message had already ended — pi never received them. Query-scoped like
	 *  `deliveredToPiToolCallIds`, for the same reason. */
	undeliverableToolCallIds = new Set<string>();
	deliveredToolResultIds = new Set<string>();
	resolvedToolResultIds = new Set<string>();
	unmatchedToolResultIds = new Set<string>();
	reportedToolResultMismatch = false;
	deferredUserMessages: DeferredUserPrompt[] = [];
	handledTerminalError = false;
	// Once visible text/thinking or a complete tool call reaches Pi, the request
	// must never be replayed on another account (duplicate side effects).
	committedOutput = false;
	/** Armed grace timer for ending a tool_use turn whose terminal stream events
	 *  (message_delta/message_stop) never arrive. The normal path ends the turn at
	 *  message_stop, AFTER message_delta delivered the real output-token count;
	 *  this is the deadlock backstop for streams that go silent instead. Managed
	 *  by schedule/cancelToolUseTurnEnd in assistant-stream.ts. The timer only
	 *  fires after a full grace period WITHOUT stream activity (`seenActivitySeq`
	 *  vs `toolUseActivitySeq`) and keeps waiting while an open tool block lacks
	 *  either complete JSON or schema-validated handler arguments. The progress-
	 *  aware stream watchdog and an independent safe-drop cap bound dead streams. */
	scheduledToolUseEnd: {
		stream: unknown;
		timer: ReturnType<typeof setTimeout>;
		action: () => void;
		source: string;
		seenActivitySeq: number;
		incompleteBlockWaits: number;
	} | null = null;
	/** Bumped on every content/usage stream event of the current message. Read by
	 *  the grace timer to tell "silent for a full grace period" from "still
	 *  streaming" without depending on wall-clock time. */
	toolUseActivitySeq = 0;

	// Tool calls the CHILD executes itself (claude.ai connectors — see
	// isChildExecutedTool). Deliberately NOT in turnToolCalls/turnToolCallIds:
	// those track calls Pi owes a result for, and Pi owes nothing here. Kept only
	// so the child's real result can be recognized when it comes back on the SDK's
	// `user` message, and so the streamed block's deltas can be skipped silently
	// instead of logging as "unmatched" (which reads like a bug).
	/** tool_use id → raw SDK tool name. */
	childExecutedToolCalls = new Map<string, string>();
	/**
	 * The same calls, for the connector-call audit trail (see connector-audit.ts).
	 *
	 * Query-scoped and deliberately NOT cleared by resetToolTracking: that runs at
	 * every child message boundary, and a call issued in one child message is only
	 * reconciled after that message ends. Clearing it there would make an abandoned
	 * call unrecordable at teardown — which is the one case the trail exists for.
	 */
	connectorCallAudit = new Map<string, ConnectorCallAuditState>();
	/**
	 * Calls the child resolves itself that are not connector calls: names not on
	 * the bridge's tool server (see child-resolved.ts). Query-scoped like
	 * connectorCallAudit, for the same reason.
	 */
	childResolvedCalls = new Map<string, { name: string; recorded: boolean }>();
	/** Claude Code session id for this query, from the SDK's `system` init message.
	 *  Undefined until it arrives; the audit trail omits the field rather than
	 *  guessing. */
	childSessionId: string | undefined;
	/** Anthropic content-block indexes of the current assistant message that carry
	 *  a child-executed tool_use. Scoped to one message: cleared at message_start,
	 *  and an index is released as soon as a new block starts there. */
	childExecutedStreamIndexes = new Set<number>();

	// Usage accounting for a Pi turn that spans SEVERAL child assistant messages.
	//
	// Every child message is a separate billed API call, and each reports its own
	// counters — `message_start`/`message_delta` REPLACE rather than accumulate. A
	// Pi turn used to end at the first tool call, so one Pi message meant one child
	// message and replacing was right. A turn containing a child-executed connector
	// call now keeps running across the child's follow-up messages, so replacing
	// would silently drop everything the earlier ones billed (measured: 55,685
	// cache-write tokens lost on a single connector turn).
	//
	// So: `turnUsageCarry` holds the totals of the child messages already COMPLETE
	// in this Pi turn, `currentMessageUsage` holds the one in flight, and the Pi
	// message reports their sum. Summing is the correct model for input and cache
	// too — each call bills its own.
	turnUsageCarry = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	currentMessageUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	/** Anthropic id of the child message `currentMessageUsage` describes. */
	currentMessageId: string | undefined;

	/**
	 * Declare which child message the following usage belongs to, banking the
	 * previous one's counters into the turn total.
	 *
	 * Keyed on the MESSAGE ID rather than on the call site, because both paths
	 * that see a message boundary can fire for the SAME message: `message_start`
	 * arrives on the stream, and the SDK then yields that message again in
	 * completed form. Banking per call site double-counted whenever the completed
	 * copy took the no-stream-events branch — which it does whenever a message
	 * produced no content blocks, since `turnSawStreamEvent` only tracks those.
	 *
	 * With no id on either side (older/streamless shapes) this degrades to
	 * banking on every call, which is what each caller means when it cannot
	 * prove otherwise.
	 */
	beginChildMessage(messageId?: unknown): void {
		const id = typeof messageId === "string" && messageId.length > 0 ? messageId : undefined;
		if (id !== undefined && id === this.currentMessageId) return; // same message
		this.turnUsageCarry.input += this.currentMessageUsage.input;
		this.turnUsageCarry.output += this.currentMessageUsage.output;
		this.turnUsageCarry.cacheRead += this.currentMessageUsage.cacheRead;
		this.turnUsageCarry.cacheWrite += this.currentMessageUsage.cacheWrite;
		this.currentMessageUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		this.currentMessageId = id;
	}

	// Per-turn (reset together)
	turnOutput: AssistantMessage | null = null;
	// The pi model id this query asked Claude Code for. turnOutput.model is
	// pinned to it: pi derives the session model from the last assistant
	// message, so adopting a substituted model id would silently re-model the
	// whole session (observed 2026-09-27, Opus 5.5 -> Opus 5).
	requestedModelId: string | null = null;
	modelSubstitutionNoted = false;
	/** Claude Code reported the requested model in this turn. With no
	 *  substitution noted, the turn ending resets the substitution streak. */
	requestedModelAnswered = false;
	turnStarted = false;
	turnSawStreamEvent = false;
	turnSawToolCall = false;

	get turnBlocks(): Array<any> {
		if (!this.turnOutput) throw new Error("turnBlocks accessed before resetTurnState");
		return this.turnOutput.content;
	}

	resetTurnState(model: Model<any>): void {
		this.turnOutput = {
			role: "assistant", content: [],
			api: model.api, provider: model.provider, model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop", timestamp: Date.now(),
		};
		this.requestedModelId = model.id;
		this.modelSubstitutionNoted = false;
		this.requestedModelAnswered = false;
		this.turnStarted = false;
		this.turnSawStreamEvent = false;
		this.turnSawToolCall = false;
		this.handledTerminalError = false;
		// A new pi message means the previous turn's stream is done with; an armed
		// end-timer for it must not fire into the new turn's state.
		if (this.scheduledToolUseEnd) {
			clearTimeout(this.scheduledToolUseEnd.timer);
			this.scheduledToolUseEnd = null;
		}
		// Usage accounting IS per-Pi-message, so it resets with the message it
		// describes — unlike tool-call tracking below.
		this.turnUsageCarry = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		this.currentMessageUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		this.currentMessageId = undefined;
		// Tool-call tracking is NOT reset here — it persists across the
		// tool-result delivery callback for the same assistant message. New
		// assistant messages call resetToolTracking() explicitly.
	}

	/** Reset state that lasts for one top-level SDK query. Tool ids are unique in
	 *  practice, but retaining these maps across queries leaked memory and could
	 *  let an accidentally reused id inherit a previous turn's delivery status. */
	resetQueryToolTracking(): void {
		this.queryToolNames.clear();
		this.deliveredToPiToolCallIds.clear();
		this.authoritativeToolCallArgs.clear();
		this.undeliverableToolCallIds.clear();
		this.resetToolTracking();
	}

	resetToolTracking(): void {
		this.turnToolCallIds = [];
		this.turnToolCalls = [];
		this.claimedToolCallIds.clear();
		this.deliveredToolResultIds.clear();
		this.resolvedToolResultIds.clear();
		this.unmatchedToolResultIds.clear();
		this.reportedToolResultMismatch = false;
		this.childExecutedToolCalls.clear();
		this.childExecutedStreamIndexes.clear();
	}

	/** Note a tool_use the child runs itself. `streamIndex` is present only on the
	 *  streamed path, where later deltas/stops for that block must be skipped. */
	noteChildExecutedToolCall(id: string | undefined, rawName: string, streamIndex?: number): void {
		// The child may execute this call before any Pi-visible event is emitted.
		// Crossing that side-effect boundary permanently forbids account replay,
		// even when the connector result or a later text delta never arrives.
		this.markOutputCommitted();
		if (id) {
			this.childExecutedToolCalls.set(id, rawName);
			// Both emission paths can see the same call (streamed block, then the
			// SDK's completed copy), so never overwrite an existing audit state —
			// that would resurrect one already recorded.
			if (!this.connectorCallAudit.has(id)) {
				this.connectorCallAudit.set(id, {
					name: rawName,
					...(this.childSessionId ? { childSessionId: this.childSessionId } : {}),
					recorded: false,
				});
			}
		}
		if (typeof streamIndex === "number") this.childExecutedStreamIndexes.add(streamIndex);
	}

	/** Note a tool_use whose name is not on the bridge's tool server and is not a
	 *  connector: the child runs it on a server of its own or rejects it, and Pi
	 *  never sees it (child-resolved.ts). `streamIndex` as for connector calls. */
	noteChildResolvedToolCall(id: string | undefined, rawName: string, streamIndex?: number): void {
		// A server the child loaded itself may have side effects; same boundary as a connector call.
		this.markOutputCommitted();
		if (id) {
			this.childExecutedToolCalls.set(id, rawName);
			if (!this.childResolvedCalls.has(id)) this.childResolvedCalls.set(id, { name: rawName, recorded: false });
		}
		if (typeof streamIndex === "number") this.childExecutedStreamIndexes.add(streamIndex);
	}

	/** Record a tool call. `final: false` is for a block that just started
	 *  streaming: its arguments are not known yet. Every other caller records a
	 *  complete input. */
	recordToolCall(id: string | undefined, toolName: string, args: Record<string, unknown> = {}, final = true): void {
		if (!id) return;
		this.queryToolNames.set(id, toolName);
		if (!this.turnToolCallIds.includes(id)) this.turnToolCallIds.push(id);
		const existing = this.turnToolCalls.find((call) => call.id === id);
		if (existing) {
			existing.toolName = toolName;
			existing.arguments = args;
			existing.final ||= final;
		} else {
			this.turnToolCalls.push({ id, toolName, arguments: args, final });
		}
		this.notifyToolRecordsChanged();
	}

	/** Replace a recorded call's arguments with its complete input. */
	updateToolCallArgs(id: string | undefined, args: Record<string, unknown>): void {
		if (!id) return;
		const existing = this.turnToolCalls.find((call) => call.id === id);
		if (!existing) return;
		existing.arguments = args;
		existing.final = true;
		this.notifyToolRecordsChanged();
	}

	private notifyToolRecordsChanged(): void {
		for (const waiter of [...this.toolRecordWaiters]) waiter();
	}

	hasRecordedToolCall(id: string | undefined): boolean {
		return Boolean(id && (this.turnToolCallIds.includes(id) || this.turnToolCalls.some((call) => call.id === id)));
	}

	markToolCallDeliveredToPi(id: string | undefined): void {
		if (id) this.deliveredToPiToolCallIds.add(id);
	}

	wasToolCallDeliveredToPi(id: string | undefined): boolean {
		return Boolean(id && this.deliveredToPiToolCallIds.has(id));
	}

	recordAuthoritativeToolCallArgs(id: string | undefined, args: Record<string, unknown>): void {
		if (!id) return;
		this.authoritativeToolCallArgs.set(id, args);
		this.updateToolCallArgs(id, args);
	}

	authoritativeArgsForToolCall(id: string | undefined): Record<string, unknown> | undefined {
		return id ? this.authoritativeToolCallArgs.get(id) : undefined;
	}

	markToolCallUndeliverable(id: string | undefined): void {
		if (id) this.undeliverableToolCallIds.add(id);
	}

	markOutputCommitted(): void {
		this.committedOutput = true;
	}

	beginQuerySettlement(): void {
		this.abortRequested = false;
		this.compactionRestartRequested = false;
		this.pendingHistoryRewrite = null;
		this.pendingModelSubstitution = null;
		this.modelSubstitutionRestartRequested = false;
		this.childSessionId = undefined;
		this.lastQueryEndCause = null;
		this.querySettledPromise = new Promise<void>((resolve) => {
			this.resolveQuerySettled = resolve;
		});
	}

	markQuerySettled(): void {
		this.resolveQuerySettled?.();
		this.resolveQuerySettled = null;
	}

	waitForQuerySettlement(): Promise<void> {
		return this.querySettledPromise;
	}

	/**
	 * Discard the live query because pi compacted its history mid tool loop.
	 * Delivering the turn's tool results into it would continue the child's own,
	 * uncompacted transcript, so pi's threshold check fires again after every
	 * tool round and each repeat costs a full summary call. Instead the query is
	 * killed and the turn re-run from pi's compacted context.
	 *
	 * The pi stream is detached first so nothing the dying query still emits can
	 * reach the new turn's stream. Its waiting MCP handlers are drained by
	 * teardownQuery with cause `compaction-restart` (their errors go to a child
	 * that is being discarded), and that cause is what makes the re-run a
	 * continuation rather than an abort orphan.
	 */
	requestCompactionRestart(): void {
		this.compactionRestartRequested = true;
		this.currentPiStream = null;
		this.deferredUserMessages = [];
		this.inputChannel?.close();
		try { (this.activeQuery as { close?: () => void } | null)?.close?.(); } catch {}
	}

	/**
	 * Claim the recorded tool call an MCP handler invocation belongs to, deciding
	 * now with what is recorded so far. See claimToolCallWhenSettled for the
	 * handler path, which waits for arguments to finalize first.
	 */
	claimToolCall(toolName: string, args: Record<string, unknown> = {}, options?: ClaimOptions): ClaimedToolCall {
		return this.decideToolCallClaim(toolName, args, options, true)!;
	}

	/**
	 * Claim for an MCP handler, waiting until the claim is certain.
	 *
	 * The SDK dispatches an MCP call as soon as it reads the control request,
	 * while the stream events that precede it on the same stdout are still queued
	 * for the bridge's message loop. So when a handler runs, the records can lag
	 * the child: its call may still be open (arguments `{}`) or not recorded yet.
	 * With one same-name call that is harmless, but with two (the model issuing
	 * two mcpScript or two read calls in one message) nothing recorded so far says
	 * which call this is, and a guess can cross-pair two live calls — the one
	 * outcome worse than failing.
	 *
	 * So a handler claims immediately only on an exact match against a FINALIZED
	 * record (after `normalizeRecorded`). Otherwise it waits: every record change
	 * re-checks, and the grace timer re-arms while the child's stream is still
	 * producing events. Once the stream has been quiet for a full grace period the
	 * claim settles on what claimToolCall would decide: the sole same-name call
	 * (keeps a benign, un-modelled divergence from stranding the call), or none.
	 * Partial arguments never choose between candidates: a call the bridge has
	 * not recorded yet could match them just as well.
	 */
	claimToolCallWhenSettled(toolName: string, args: Record<string, unknown> = {}, options?: ClaimOptions): Promise<ClaimedToolCall> {
		const immediate = this.decideToolCallClaim(toolName, args, options, false);
		if (immediate) return Promise.resolve(immediate);
		return new Promise<ClaimedToolCall>((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let seenActivitySeq = this.toolUseActivitySeq;
			let waits = 0;
			const finish = (claim: ClaimedToolCall): void => {
				if (timer) clearTimeout(timer);
				this.toolRecordWaiters.delete(onRecordsChanged);
				resolve({ ...claim, waited: true });
			};
			const onRecordsChanged = (): void => {
				const claim = this.decideToolCallClaim(toolName, args, options, false);
				if (claim) finish(claim);
			};
			const arm = (): void => {
				timer = setTimeout(onTimer, TOOL_CLAIM_GRACE_MS);
				timer.unref?.();
			};
			const onTimer = (): void => {
				if (this.toolUseActivitySeq !== seenActivitySeq && ++waits < TOOL_CLAIM_MAX_WAITS) {
					seenActivitySeq = this.toolUseActivitySeq;
					arm();
					return;
				}
				finish(this.decideToolCallClaim(toolName, args, options, true)!);
			};
			this.toolRecordWaiters.add(onRecordsChanged);
			arm();
		});
	}

	/** Returns the claim, or undefined when `settled` is false and only waiting
	 *  can make the claim certain. A settled decision always returns. */
	private decideToolCallClaim(toolName: string, args: Record<string, unknown>, options: ClaimOptions | undefined, settled: boolean): ClaimedToolCall | undefined {
		const unclaimed = this.turnToolCalls.filter((call) => !this.claimedToolCallIds.has(call.id));
		const byName = unclaimed.filter((call) => call.toolName === toolName);
		const exact = byName.filter((call) => call.final && recordMatchesHandlerArgs(call, args, options));
		let chosen: TurnToolCallRecord | undefined;
		let match: ClaimedToolCall["match"] = "none";
		let ambiguous = false;

		let argsMismatch = false;
		if (exact.length > 0) {
			// Identical-args duplicates are interchangeable: the first unclaimed wins.
			chosen = exact[0];
			match = "tool-args";
			ambiguous = exact.length > 1;
		} else if (!settled) {
			return undefined;
		} else if (byName.length === 1) {
			// A single unclaimed call of this tool type is the only call this
			// handler can possibly belong to, so claim it even when the recorded
			// arguments differ. Known sources of divergence:
			//   - the SDK can invoke the handler after content_block_start but
			//     before input_json_delta/content_block_stop finalizes arguments,
			//     so the record still holds `{}` (the handler path waits for this);
			//   - the handler receives the MCP server's schema-VALIDATED copy of
			//     the input while the record holds the raw streamed input
			//     (`normalizeRecorded` covers the stripped-key case; anything it
			//     does not model still lands here).
			// Refusing here stranded the call outright: the handler errored into
			// the child while pi's real result sat queued forever (diag log
			// 2026-07-28, `edit` with argKeys [edits, path] on both sides). A
			// same-type sole-candidate claim is strictly safer than that. With
			// SEVERAL same-name candidates and no exact match we still refuse —
			// cross-pairing two live calls is the one outcome worse than failing.
			chosen = byName[0];
			match = "tool-name";
			argsMismatch = byName[0].final && hasRecordedArgs(byName[0].arguments);
		}

		if (!chosen) return { match: "none", ambiguous: false, available: unclaimed.length };
		this.claimedToolCallIds.add(chosen.id);
		return {
			toolCallId: chosen.id, match, ambiguous, available: unclaimed.length,
			...(argsMismatch ? { argsMismatch, recordedArgKeys: Object.keys(chosen.arguments).sort() } : {}),
		};
	}

	/**
	 * Drain results still queued in `pendingResults` and report what was dropped.
	 *
	 * Called at a child MESSAGE boundary (message_start / the no-stream-events
	 * assistant fallback): by then the child has necessarily received every tool
	 * result for the previous message — a handler that matched resolved its result
	 * directly or from this queue, and one that never matched already returned an
	 * error. Whatever is still queued therefore belongs to a call whose handler
	 * gave up, and no consumer will ever come for it. Left in place, each entry
	 * poisons every later mismatch report for the whole query (queued>0 with 0/0
	 * counters and no tool names) and forces a session rebuild per turn.
	 */
	takeStaleQueuedResults(): Array<{ id: string; toolName: string }> {
		if (this.pendingResults.size === 0) return [];
		const stale = [...this.pendingResults.keys()].map((id) => ({
			id,
			toolName: this.queryToolNames.get(id) ?? "unknown",
		}));
		this.pendingResults.clear();
		return stale;
	}

	markToolResultDelivered(id: string | undefined): void {
		if (id) this.deliveredToolResultIds.add(id);
	}

	markToolResultResolved(id: string | undefined): void {
		if (id) this.resolvedToolResultIds.add(id);
	}

	markToolResultUnmatched(id: string | undefined): void {
		if (id) this.unmatchedToolResultIds.add(id);
	}

	toolResultProgress(): ToolResultProgress {
		const expectedIds = unique([
			...this.turnToolCalls.map((call) => call.id),
			...this.turnToolCallIds,
		]);
		const deliveredIds = unique(this.deliveredToolResultIds);
		const resolvedIds = unique(this.resolvedToolResultIds);
		const waitingIds = unique(this.pendingToolCalls.keys());
		const queuedIds = unique(this.pendingResults.keys());
		const unmatchedResultIds = unique(this.unmatchedToolResultIds);
		const missingDeliveredIds = expectedIds.filter((id) => !this.deliveredToolResultIds.has(id));
		const unresolvedIds = expectedIds.filter((id) => !this.resolvedToolResultIds.has(id));
		const affectedIds = new Set([...missingDeliveredIds, ...unresolvedIds, ...waitingIds, ...queuedIds, ...unmatchedResultIds]);
		const counts = new Map<string, number>();
		if (affectedIds.size > 0) {
			// Name the affected ids from the query-scoped map, not just this
			// message's records: a queued straggler from an earlier child message is
			// exactly the case a mismatch report exists for, and this message's
			// turnToolCalls no longer knows it.
			for (const id of affectedIds) {
				const name = this.queryToolNames.get(id)
					?? this.turnToolCalls.find((call) => call.id === id)?.toolName
					?? "unknown";
				counts.set(name, (counts.get(name) ?? 0) + 1);
			}
		} else {
			for (const call of this.turnToolCalls) {
				counts.set(call.toolName, (counts.get(call.toolName) ?? 0) + 1);
			}
		}
		return {
			expectedIds,
			deliveredIds,
			resolvedIds,
			waitingIds,
			queuedIds,
			unmatchedResultIds,
			missingDeliveredIds,
			unresolvedIds,
			toolNames: [...counts.entries()]
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
				.map(([name, count]) => ({ name, count })),
			expectedCount: expectedIds.length,
			deliveredCount: deliveredIds.length,
			resolvedCount: resolvedIds.length,
			waitingCount: waitingIds.length,
			queuedCount: queuedIds.length,
			unmatchedResultCount: unmatchedResultIds.length,
		};
	}
}

let _ctx = new QueryContext();
const contextStack: QueryContext[] = [];

export function ctx(): QueryContext { return _ctx; }

export function stackDepth(): number { return contextStack.length; }

/** The top-level (user-facing) context, below any pushed subagent contexts. */
export function rootCtx(): QueryContext { return contextStack.length > 0 ? contextStack[0] : _ctx; }

export function pushContext(): void {
	if (!_ctx.activeQuery) throw new Error("pushContext() called with no active query");
	contextStack.push(_ctx);
	_ctx = new QueryContext();
}

export function popContext(): void {
	if (contextStack.length === 0) throw new Error("popContext() called with empty stack");
	const parent = contextStack[contextStack.length - 1];
	parent.deferredUserMessages.push(..._ctx.deferredUserMessages);
	_ctx = contextStack.pop()!;
}

/** Pop the context that belongs to ONE specific query, wherever it sits.
 *
 *  The common case is `target === ctx()` and this is exactly popContext(). The
 *  reason this exists: a reentrant parent query can end ABNORMALLY (abort, child
 *  process death) while its own subagent's context is still pushed above it. A
 *  bare popContext() there would discard the live grandchild's context and
 *  merge the wrong deferred messages. Instead, splice `target` out of the stack
 *  and hand its deferred messages to its own parent (the element below it), so
 *  the still-live contexts above keep their positions and later pops restore
 *  the correct lineage. Returns false when `target` is nowhere in the state —
 *  already popped — so callers can treat that as "someone else tore this down". */
export function popContextFor(target: QueryContext): boolean {
	if (_ctx === target) {
		popContext();
		return true;
	}
	const idx = contextStack.indexOf(target);
	if (idx < 0) return false;
	const parent = idx > 0 ? contextStack[idx - 1] : undefined;
	parent?.deferredUserMessages.push(...target.deferredUserMessages);
	contextStack.splice(idx, 1);
	return true;
}

// Test-only: drop all state so test files can start from a clean module.
// Not called from production.
export function resetStack(): void {
	_ctx = new QueryContext();
	contextStack.length = 0;
}
