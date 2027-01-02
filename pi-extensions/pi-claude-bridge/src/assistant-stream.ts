import { calculateCost, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { appendIntegrityEntry, modelSubstitutionStreak, resetModelSubstitutionStreak, safeNotify, setSharedSession, sharedSession } from "./bridge-state.js";
import { modelDisplayName } from "./models.js";
import { connectorResultByteSize, recordConnectorCallResult } from "./connector-audit.js";
import { childResolvedOutcome, isPiToolCall, recordChildResolvedResult } from "./child-resolved.js";
import { isChildExecutedTool } from "./connectors.js";
import { debug, diagDump } from "./debug.js";
import { narrationSignatureOf, narrationTextBlock } from "./narration.js";
import { ctx, type QueryContext } from "./query-state.js";
import { mapToolArgs, mapToolName } from "./tool-mapping.js";

// --- Usage helpers ---

function updateUsage(output: AssistantMessage, usage: Record<string, number | undefined>, model: Model<any>): void {
	// Anthropic reports per-message counters and RE-reports them as the message
	// grows, so the in-flight message's figures are replaced, not added. What is
	// added is every child message already finished in this Pi turn — see
	// `turnUsageCarry` in query-state.ts for why a turn can span several.
	const c = ctx();
	const current = c.currentMessageUsage;
	const carry = c.turnUsageCarry;
	if (usage.input_tokens != null) current.input = usage.input_tokens;
	if (usage.output_tokens != null) current.output = usage.output_tokens;
	if (usage.cache_read_input_tokens != null) current.cacheRead = usage.cache_read_input_tokens;
	if (usage.cache_creation_input_tokens != null) current.cacheWrite = usage.cache_creation_input_tokens;
	output.usage.input = carry.input + current.input;
	output.usage.output = carry.output + current.output;
	output.usage.cacheRead = carry.cacheRead + current.cacheRead;
	output.usage.cacheWrite = carry.cacheWrite + current.cacheWrite;
	output.usage.totalTokens = output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
	calculateCost(model, output.usage);
	const promptTokens = output.usage.input + output.usage.cacheRead + output.usage.cacheWrite;
	const cachePct = promptTokens > 0 ? Math.round(output.usage.cacheRead / promptTokens * 100) : 0;
	debug(`usage: in=${output.usage.input} out=${output.usage.output} cacheRead=${output.usage.cacheRead} cacheWrite=${output.usage.cacheWrite} total=${output.usage.totalTokens} cachePct=${cachePct}% model=${model.id}`);
}

// --- Provider helpers: misc ---

function mapStopReason(reason: string | undefined): "stop" | "length" | "toolUse" {
	switch (reason) {
		case "tool_use": return "toolUse";
		case "max_tokens": return "length";
		case "end_turn": default: return "stop";
	}
}

export function parsePartialJson(input: string, fallback: Record<string, unknown>): Record<string, unknown> {
	if (!input) return fallback;
	try { return JSON.parse(input); } catch { return fallback; }
}

/** Return an object only when the streamed input is syntactically complete.
 *  Never use parsePartialJson's fallback to decide that a tool is executable:
 *  a half-written required field otherwise degrades to `{}` (or mapper defaults)
 *  and can dispatch the wrong operation. */
export function parseCompleteToolJson(input: string): Record<string, unknown> | undefined {
	if (!input) return undefined;
	try {
		const parsed = JSON.parse(input);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed as Record<string, unknown>
			: undefined;
	} catch {
		return undefined;
	}
}

// Both take the query context explicitly (defaulting to the live one) so the
// completion/teardown closures in index.ts can finalize the stream of the query
// they were created for — under reentrancy the live ctx() is the subagent's.
export function ensureTurnStarted(c: QueryContext = ctx()): void {
	if (!c.turnStarted && c.currentPiStream && c.turnOutput) {
		c.currentPiStream.push({ type: "start", partial: c.turnOutput });
		c.turnStarted = true;
	}
}

export function finalizeCurrentStream(stopReason?: string, c: QueryContext = ctx()): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	settleTurnModel(c);
	debug(`provider: finalizeCurrentStream called, stopReason=${stopReason}, turnOutput=${JSON.stringify({stopReason: c.turnOutput.stopReason, error: c.turnOutput.errorMessage})}`);
	if (!c.turnStarted) ensureTurnStarted(c);
	releaseHeldThinking(c);
	const reason = stopReason === "length" ? "length" : "stop";
	c.currentPiStream.push({ type: "done", reason, message: c.turnOutput });
	c.currentPiStream.end();
	c.currentPiStream = null;
}

// --- Thinking blocks: reasoning, or a note for the user ---
//
// Which of the two a block is stands in its signature, the block's last delta
// (narration.ts). With notes shown, nothing about a thinking block is pushed
// before the block ends, so a note never appears as thinking first. A held
// block is already in the turn's content; `index` marks it as still open.

/** Push a finished thinking block to Pi: a note as text, reasoning as thinking. */
function pushThinkingBlock(c: QueryContext, index: number): void {
	const note = c.showNarration ? narrationTextBlock(c.turnBlocks[index]) : undefined;
	if (note) {
		c.turnBlocks[index] = note;
		c.currentPiStream?.push({ type: "text_start", contentIndex: index, partial: c.turnOutput! });
		c.currentPiStream?.push({ type: "text_delta", contentIndex: index, delta: note.text, partial: c.turnOutput! });
		c.currentPiStream?.push({ type: "text_end", contentIndex: index, content: note.text, partial: c.turnOutput! });
		return;
	}
	const { thinking } = c.turnBlocks[index];
	c.currentPiStream?.push({ type: "thinking_start", contentIndex: index, partial: c.turnOutput! });
	if (thinking) c.currentPiStream?.push({ type: "thinking_delta", contentIndex: index, delta: thinking, partial: c.turnOutput! });
	c.currentPiStream?.push({ type: "thinking_end", contentIndex: index, content: thinking, partial: c.turnOutput! });
}

/** Push a thinking block the stream never closed. Every path that ends a Pi
 *  stream (done, error, abort, forced tool-use end) calls this first; what was
 *  received is in the final message either way, and the host must have seen it.
 *  Not for an attempt that is discarded and replayed on another account. */
export function releaseHeldThinking(c: QueryContext): void {
	if (!c.showNarration || !c.currentPiStream || !c.turnOutput) return;
	c.turnBlocks.forEach((block: any, index: number) => {
		if (block.type !== "thinking" || !("index" in block)) return;
		delete block.index;
		pushThinkingBlock(c, index);
	});
}

// --- Tool-use turn end: deferred to the stream's terminal events ---
//
// The Claude Code CLI dispatches MCP tool calls (and the SDK yields the
// completed assistant message) BEFORE the stream's message_delta arrives — and
// message_delta is what carries the message's REAL output-token count (measured:
// handler invoked ~45ms before message_delta on every tool-use turn). Ending
// the pi stream at either of those early signals therefore froze usage at the
// message_start placeholder values, which is why pi sessions recorded 1–7
// output tokens per tool-use turn while the final text turn recorded hundreds
// (2026-07-28 token test, both bridge panes).
//
// So the turn now ends at message_stop, exactly like the streamed-text case,
// and the early signals only ARM a grace timer. The timer is the deadlock
// backstop for the one observed case where the terminal events never arrive
// (pi 0.80 steer draining): pi cannot execute tools before the stream ends, and
// the MCP handler cannot resolve before pi executes, so a stream that has gone
// silent must be ended by force — just 1.5s later instead of immediately.
//
// "Gone silent" is the operative condition. Both early signals fire as soon as
// the FIRST tool_use block of a message completes — the SDK yields a per-block
// partial copy of the assistant message, and Claude Code can invoke the MCP
// handler — while a model that issued several calls in one message is still
// streaming the later blocks. A fixed 1.5s timer armed at that point cut those
// blocks off: the pi turn ended carrying the later calls with `{}` arguments
// (pi rejected them) or not at all (the child then waited forever for a result
// pi could never produce; measured 2026-09-02 on Fable 5.1, which parallelizes
// ~30% of its tool turns: 47 minutes of silence until a manual abort). So the
// timer now measures silence: it fires only after a full grace period with no
// stream activity, and while a tool block is still open it defers up to a hard
// cap. An open block is force-ended only when its JSON is syntactically complete
// or its MCP handler supplied schema-validated arguments. Otherwise the grace
// timer keeps waiting and the progress-aware stream-idle watchdog owns the hard
// 90s dead-stream cutoff; incomplete arguments are never dispatched.

const TOOL_USE_END_GRACE_MS = 1500;
/** Independent safety cutoff for an incomplete block. The normal stream-idle
 * watchdog usually fires at the same 90s boundary, but this backstop still
 * drops (never executes) the block when that watchdog was configured off. */
const TOOL_USE_INCOMPLETE_BLOCK_MAX_WAITS = 60;

function openToolBlocks(c: QueryContext): any[] {
	if (!c.turnOutput) return [];
	return c.turnBlocks.filter((b: any) => b.type === "toolCall" && "partialJson" in b);
}

/** Resolve an open block only from input known to be complete. The handler copy
 *  wins because createSdkMcpServer invokes it only after schema validation. */
function executableArgsForOpenBlock(c: QueryContext, block: any): Record<string, unknown> | undefined {
	const authoritative = c.authoritativeArgsForToolCall(block.id);
	if (authoritative) return authoritative;
	const complete = parseCompleteToolJson(block.partialJson);
	return complete ? mapToolArgs(block.name, complete) : undefined;
}

function unsafeOpenToolBlocks(c: QueryContext): any[] {
	return openToolBlocks(c).filter((block) => !executableArgsForOpenBlock(c, block));
}

/** Seal safe open blocks and remove unsafe ones from the final Pi message.
 *
 * A normal stream sends content_block_stop first. This recovery path exists for
 * missing terminal events. A block with complete JSON (or validated handler
 * args) can be finalized safely. A syntactically incomplete block cannot: it is
 * removed, marked undeliverable, and later returns an explicit error to Claude.
 * Pi may have seen transient toolcall_start/delta events, but its authoritative
 * done message never contains the dropped call, so it cannot execute it. */
function settleOpenToolBlocks(c: QueryContext): void {
	const open = openToolBlocks(c);
	if (open.length === 0) return;
	const sealed: any[] = [];
	const dropped: any[] = [];
	// Work backwards so removing an unsafe block cannot shift indexes of blocks
	// still to be examined.
	for (const block of [...open].reverse()) {
		const index = c.turnBlocks.indexOf(block);
		const args = executableArgsForOpenBlock(c, block);
		if (!args) {
			c.markToolCallUndeliverable(block.id);
			c.turnBlocks.splice(index, 1);
			dropped.push(block);
			continue;
		}
		block.arguments = args;
		c.updateToolCallArgs(block.id, args);
		delete block.partialJson;
		delete block.index;
		c.currentPiStream?.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: c.turnOutput });
		sealed.push(block);
	}
	if (sealed.length > 0) {
		const names = sealed.map((b: any) => b.name);
		debug(`settleOpenToolBlocks: forced turn end safely sealed ${sealed.length} still-streaming tool block(s): ${names.join(", ")}`);
		diagDump("tool_use_turn_forced_with_open_blocks", { count: sealed.length, blocks: sealed.map((b: any) => ({ id: b.id, toolName: b.name, argKeys: Object.keys(b.arguments ?? {}) })) });
		appendIntegrityEntry("tool_use_turn_forced_with_open_blocks", { count: sealed.length, toolNames: names });
	}
	if (dropped.length > 0) {
		const names = dropped.map((b: any) => b.name);
		debug(`settleOpenToolBlocks: dropped ${dropped.length} incomplete tool block(s) instead of executing partial arguments: ${names.join(", ")}`);
		diagDump("incomplete_tool_calls_dropped", { count: dropped.length, blocks: dropped.map((b: any) => ({ id: b.id, toolName: b.name })) });
		appendIntegrityEntry("incomplete_tool_calls_dropped", { count: dropped.length, toolNames: names });
		safeNotify(`Claude bridge: dropped ${dropped.length} incomplete tool call(s) instead of executing partial arguments (${names.slice(0, 6).join(", ")}). Claude will receive an error and may retry.`, "warning");
	}
}

/** End the current pi stream as a tool_use turn boundary. Safe to call when the
 *  turn already ended (no-op). Every toolCall block in the delivered message is
 *  recorded as handed to pi — the one fact a later MCP handler needs to know
 *  whether waiting for pi's result can ever succeed. */
export function endToolUseTurn(c: QueryContext): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	settleTurnModel(c);
	cancelScheduledToolUseEnd(c);
	releaseHeldThinking(c);
	settleOpenToolBlocks(c);
	for (const block of c.turnBlocks) {
		if (block?.type === "toolCall") c.markToolCallDeliveredToPi(block.id);
	}
	c.turnOutput.stopReason = "toolUse";
	c.currentPiStream.push({ type: "done", reason: "toolUse", message: c.turnOutput });
	c.currentPiStream.end();
	c.currentPiStream = null;
}

export function cancelScheduledToolUseEnd(c: QueryContext): void {
	if (!c.scheduledToolUseEnd) return;
	clearTimeout(c.scheduledToolUseEnd.timer);
	c.scheduledToolUseEnd = null;
}

/** Record that the current message is still producing stream events. Cheap on
 *  purpose (a counter bump per delta); the armed grace timer reads it when it
 *  fires and re-arms instead of ending a turn that is demonstrably alive. */
export function noteToolUseTurnActivity(c: QueryContext): void {
	c.toolUseActivitySeq++;
}

function armToolUseEndTimer(c: QueryContext): void {
	const armed = c.scheduledToolUseEnd;
	if (!armed) return;
	const timer = setTimeout(() => fireToolUseEndTimer(c), TOOL_USE_END_GRACE_MS);
	timer.unref?.();
	armed.timer = timer;
}

function fireToolUseEndTimer(c: QueryContext): void {
	const armed = c.scheduledToolUseEnd;
	if (!armed) return;
	if (c.currentPiStream !== armed.stream) {
		c.scheduledToolUseEnd = null;
		return;
	}
	if (c.toolUseActivitySeq !== armed.seenActivitySeq) {
		// Stream events arrived during the grace period: the message is still being
		// produced (typically a later parallel tool block). Wait for a full quiet
		// period before judging it dead.
		armed.seenActivitySeq = c.toolUseActivitySeq;
		armed.incompleteBlockWaits = 0;
		armToolUseEndTimer(c);
		return;
	}
	const open = openToolBlocks(c);
	const unsafe = unsafeOpenToolBlocks(c);
	if (unsafe.length > 0) {
		// Do not turn a half-written JSON object into mapper defaults and dispatch it.
		// Keep checking cheaply; non-ping stream progress re-arms both this timer and
		// the 90s idle watchdog. The independent 90s cap below still drops the block
		// safely if the watchdog was explicitly disabled.
		armed.incompleteBlockWaits++;
		if (armed.incompleteBlockWaits < TOOL_USE_INCOMPLETE_BLOCK_MAX_WAITS) {
			debug(`scheduleToolUseTurnEnd: stream quiet with ${unsafe.length}/${open.length} incomplete tool block(s) (${armed.source}) — waiting for complete JSON or validated handler args (${armed.incompleteBlockWaits}/${TOOL_USE_INCOMPLETE_BLOCK_MAX_WAITS})`);
			armToolUseEndTimer(c);
			return;
		}
		debug(`scheduleToolUseTurnEnd: incomplete tool block remained silent for ${TOOL_USE_END_GRACE_MS * TOOL_USE_INCOMPLETE_BLOCK_MAX_WAITS}ms (${armed.source}) — ending turn and dropping unsafe calls`);
	}
	const openSummary = unsafe.length > 0
		? `, ${unsafe.length} incomplete block(s) will be dropped`
		: open.length > 0
			? `, ${open.length} safely recoverable open block(s)`
			: "";
	debug(`scheduleToolUseTurnEnd: no terminal stream event after ${TOOL_USE_END_GRACE_MS}ms of silence (${armed.source}${openSummary}) — force-ending tool_use turn`);
	c.scheduledToolUseEnd = null;
	armed.action();
}

/**
 * Arm the grace timer that force-ends the current tool_use turn if the stream's
 * terminal events never arrive. First arming per stream wins; message_stop (or
 * resetTurnState) disarms it. `action` runs only if the SAME stream is still
 * current when the grace elapses — a turn that ended normally makes it a no-op —
 * and only after a full grace period with no stream activity (see
 * fireToolUseEndTimer for the open-block deferral).
 */
export function scheduleToolUseTurnEnd(c: QueryContext, action: () => void, source: string): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	if (c.scheduledToolUseEnd?.stream === c.currentPiStream) return;
	cancelScheduledToolUseEnd(c);
	c.scheduledToolUseEnd = {
		stream: c.currentPiStream,
		timer: undefined as unknown as ReturnType<typeof setTimeout>,
		action,
		source,
		seenActivitySeq: c.toolUseActivitySeq,
		incompleteBlockWaits: 0,
	};
	armToolUseEndTimer(c);
}

/**
 * Drop queued tool results that no handler can ever consume again, and say so
 * everywhere it matters. Runs at a child message boundary — by then every
 * handler for the previous message has either resolved (directly or from this
 * queue) or already returned an error, so anything still queued is the real
 * output of a call whose handler gave up. See takeStaleQueuedResults for why
 * leaving them queued poisoned every later mismatch report and forced a
 * session rebuild per turn.
 */
export function reapStaleQueuedResults(c: QueryContext): void {
	const stale = c.takeStaleQueuedResults();
	if (stale.length === 0) return;
	const names = stale.map((entry) => entry.toolName);
	debug(`reapStaleQueuedResults: dropping ${stale.length} queued tool result(s) with no possible consumer:`, names.join(", "));
	diagDump("stale_queued_tool_results_dropped", { count: stale.length, stale });
	appendIntegrityEntry("stale_queued_tool_results_dropped", { count: stale.length, stale });
	safeNotify(
		`Claude bridge: dropped ${stale.length} tool result(s) whose handler never matched (${names.slice(0, 6).join(", ")}${names.length > 6 ? ", …" : ""}). ` +
		`The model saw an error for these calls and may retry them.`,
		"warning",
	);
}

/** Compare model ids ignoring context-window tags and dated snapshot suffixes. */
export function sameBridgeModel(left: string, right: string): boolean {
	const canonical = (id: string) => id.trim().toLowerCase().replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "");
	return canonical(left) === canonical(right);
}

/** Records the model Claude Code reports for the running turn.
 *
 *  The pi turn keeps the REQUESTED model id no matter what is reported: pi
 *  derives the session model from the last assistant message, so adopting a
 *  substituted id would silently switch the whole session (2026-09-27: one
 *  refusal-fallback turn on Opus 5 re-modelled an Opus 5.5 session and every
 *  later prompt ran on Opus 5, with no model_change record). A different
 *  family is a substitution: it is recorded, surfaced, and the Claude session
 *  restarts at the next pi callback (next tool round or next prompt) so Claude
 *  Code's persisted swap does not stick. Synthetic frames ("<synthetic>") are
 *  ignored. */
export function updateTurnOutputModel(modelId: unknown, source = "assistant"): void {
	const c = ctx();
	if (typeof modelId !== "string" || !modelId || !c.turnOutput) return;
	if (modelId.startsWith("<")) return;
	const requested = c.requestedModelId ?? c.turnOutput.model;
	if (sameBridgeModel(requested, modelId)) {
		c.requestedModelAnswered = true;
		return;
	}
	noteModelSubstitution(requested, modelId, source);
}

/** A turn that ended answered by the requested model, with no substitution,
 *  ends the substitution streak. Decided at the turn end, not at the first
 *  matching report: a refusal-fallback turn opens on the requested model and
 *  switches mid-turn, and resetting there would make the restart cap
 *  unreachable. */
function settleTurnModel(c: QueryContext): void {
	if (c.requestedModelAnswered && !c.modelSubstitutionNoted) resetModelSubstitutionStreak();
}

export function noteModelSubstitution(requested: string, reported: string, source: string): void {
	const c = ctx();
	if (c.modelSubstitutionNoted) return;
	c.modelSubstitutionNoted = true;
	c.pendingModelSubstitution = { requested, reported };
	debug(`provider: Claude answered with ${reported} instead of ${requested} (${source}); keeping ${requested} and restarting the Claude session at the next tool round or prompt`);
	diagDump("model_substituted", { requested, reported, source });
	appendIntegrityEntry("model_substituted", { requested, reported, source });
	if (sharedSession) {
		setSharedSession({ ...sharedSession, needsRebuild: true, forceRotate: true, rebuildReason: "model-substitution" });
	}
	// One warning per streak: a restarted query that is substituted again is
	// covered by this first notice and, past the cap, by the capped notice.
	if (modelSubstitutionStreak.restarts > 0 || modelSubstitutionStreak.capNotified) return;
	safeNotify(
		`Pi Claude: Claude Code answered with ${modelDisplayName(reported)} instead of ${modelDisplayName(requested)}. ` +
		`The session stays on ${modelDisplayName(requested)}; the Claude session restarts at the next step so the substitution does not stick.`,
		"warning",
	);
}

/** Force-finalizes the current pi turn as a tool_use boundary when its terminal
 *  stream events never arrived (the grace-timer action armed by an MCP handler
 *  invocation — see scheduleToolUseTurnEnd).
 *
 *  Observed with Claude Code under pi 0.80's steer draining (tool result and
 *  drained steer arrive in one provider call): the NEXT tool turn's tool_use
 *  streams in, the SDK invokes the MCP handler — and neither terminal event
 *  ever arrives. The invocation itself proves the assistant turn is committed,
 *  so end the pi stream here exactly like the `message_stop` path; otherwise
 *  the handler blocks on a result pi will never deliver (deadlock). No-op when
 *  the turn already ended (stream null) or the tool call isn't part of the
 *  currently streamed turn. */
export function finalizeToolUseTurnFromMcpInvocation(
	queryCtx: QueryContext,
	toolCallId: string,
	toolName: string,
	mappedArgs: Record<string, unknown>,
): void {
	if (!queryCtx.currentPiStream || !queryCtx.turnOutput) return;
	releaseHeldThinking(queryCtx);
	let idx = queryCtx.turnBlocks.findIndex((b: any) => b.type === "toolCall" && b.id === toolCallId);
	if (idx >= 0) {
		const block = queryCtx.turnBlocks[idx] as any;
		if ("partialJson" in block) {
			// Stream ended before content_block_stop — settle the args from the
			// partial JSON the same way content_block_stop would have.
			block.arguments = mapToolArgs(block.name, parsePartialJson(block.partialJson, block.arguments));
			queryCtx.updateToolCallArgs(block.id, block.arguments);
			delete block.partialJson;
			delete block.index;
			queryCtx.currentPiStream.push({ type: "toolcall_end", contentIndex: idx, toolCall: block, partial: queryCtx.turnOutput });
		}
	} else {
		// The invocation can arrive before the tool_use is streamed at all
		// (observed after a tool-result+steer provider call reset the turn):
		// synthesize the toolCall from the claim — the MCP call carries the
		// authoritative id, name, and arguments.
		queryCtx.turnBlocks.push({ type: "toolCall", id: toolCallId, name: toolName, arguments: mappedArgs });
		idx = queryCtx.turnBlocks.length - 1;
		const block = queryCtx.turnBlocks[idx] as any;
		queryCtx.currentPiStream.push({ type: "toolcall_start", contentIndex: idx, partial: queryCtx.turnOutput });
		queryCtx.currentPiStream.push({ type: "toolcall_end", contentIndex: idx, toolCall: block, partial: queryCtx.turnOutput });
	}
	queryCtx.turnSawToolCall = true;
	debug(`mcp handler: finalizing tool_use turn from MCP invocation [${toolCallId}] (${toolName}) — terminal stream events never arrived`);
	endToolUseTurn(queryCtx);
}

/** Maps Anthropic stream events to pi stream events (text, thinking, toolcall).
 *  On message_stop with tool_use: ends currentPiStream so pi can execute the tool. */
export function processStreamEvent(
	message: SDKMessage,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
): void {
	const c = ctx();
	if (!c.currentPiStream || !c.turnOutput) return;
	const event = (message as SDKMessage & { event: any }).event;
	if (event?.type === "ping") return;
	// Any non-ping event proves the message is still being produced; the armed
	// grace timer must not treat this stream as silent.
	noteToolUseTurnActivity(c);
	if (event?.type === "message_stop" && !c.turnSawToolCall) {
		debug("processStreamEvent: ignoring bare message_stop with no streamed content/tool call");
		return;
	}

	if (event?.type === "message_start") {
		// The child moving to a new message proves every result for the previous
		// one reached it; anything still queued can never be consumed.
		reapStaleQueuedResults(c);
		c.resetToolTracking();
		// A new child message begins: bank what the previous one billed before its
		// counters are replaced. No-op on the turn's first, and no-op if this same
		// message was already declared (see beginChildMessage).
		c.beginChildMessage(event.message?.id);
		updateTurnOutputModel(event.message?.model);
		if (event.message?.usage) updateUsage(c.turnOutput, event.message.usage, model);
		return;
	}

	if (event?.type === "content_block_start") {
		c.turnSawStreamEvent = true;
		ensureTurnStarted();
		// A new block owns this index from here on, so release any child-executed
		// claim on it. Belt-and-braces against a missed message_start: without this
		// a stale index could silently swallow a later text block's deltas.
		c.childExecutedStreamIndexes.delete(event.index);
		if (event.content_block?.type === "tool_use" && isChildExecutedTool(event.content_block.name)) {
			// The child runs this one itself — mirroring it into the Pi stream would
			// make Pi's agent loop dispatch a tool it does not have. See
			// isChildExecutedTool.
			c.noteChildExecutedToolCall(event.content_block.id, event.content_block.name, event.index);
			debug(`processStreamEvent: child-executed tool ${event.content_block.name} [${event.content_block.id}] — not mirrored as a Pi tool call`);
			return;
		}
		if (event.content_block?.type === "tool_use" && !isPiToolCall(event.content_block.name, customToolNameToPi, c.toolNaming)) {
			// Not a tool on the bridge's server: the child runs it on a server of its
			// own or rejects it. Mirroring it made Pi run rejected calls the model
			// never saw the output of (child-resolved.ts).
			c.noteChildResolvedToolCall(event.content_block.id, event.content_block.name, event.index);
			debug(`processStreamEvent: child-resolved tool ${event.content_block.name} [${event.content_block.id}] — not on the bridge's tool server, not mirrored as a Pi tool call`);
			return;
		}
		if (event.content_block?.type === "text") {
			c.turnBlocks.push({ type: "text", text: "", index: event.index });
			c.currentPiStream!.push({ type: "text_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else if (event.content_block?.type === "thinking") {
			c.turnBlocks.push({ type: "thinking", thinking: "", thinkingSignature: "", index: event.index });
			if (!c.showNarration) c.currentPiStream!.push({ type: "thinking_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else if (event.content_block?.type === "tool_use") {
			c.turnSawToolCall = true;
			const mappedName = mapToolName(event.content_block.name, customToolNameToPi);
			// Not final: the arguments stream in as input_json_delta and are only
			// known at content_block_stop.
			c.recordToolCall(event.content_block.id, mappedName, {}, false);
			c.turnBlocks.push({
				type: "toolCall", id: event.content_block.id,
				name: mappedName,
				arguments: (event.content_block.input as Record<string, unknown>) ?? {},
				partialJson: "", index: event.index,
			});
			c.currentPiStream!.push({ type: "toolcall_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else {
			debug("processStreamEvent: unhandled content_block_start type", event.content_block?.type);
		}
		return;
	}

	if (event?.type === "content_block_delta") {
		// A child-executed tool's argument deltas have no Pi block to land in. Skip
		// them here rather than letting the lookup below miss, so the "unmatched"
		// warning keeps meaning "something is wrong". Unlike that stale-event case
		// this IS a live event for the current message, so it still counts as one.
		if (c.childExecutedStreamIndexes.has(event.index)) {
			c.turnSawStreamEvent = true;
			return;
		}
		const index = c.turnBlocks.findIndex((b: any) => b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) {
			debug("processStreamEvent: ignoring unmatched content_block_delta", event.index);
			return;
		}
		c.turnSawStreamEvent = true;
		if (event.delta?.type === "text_delta" && block.type === "text") {
			block.text += event.delta.text;
			c.currentPiStream!.push({ type: "text_delta", contentIndex: index, delta: event.delta.text, partial: c.turnOutput });
		} else if (event.delta?.type === "thinking_delta" && block.type === "thinking") {
			block.thinking += event.delta.thinking;
			if (!c.showNarration) c.currentPiStream!.push({ type: "thinking_delta", contentIndex: index, delta: event.delta.thinking, partial: c.turnOutput });
		} else if (event.delta?.type === "input_json_delta" && block.type === "toolCall") {
			block.partialJson += event.delta.partial_json;
			block.arguments = parsePartialJson(block.partialJson, block.arguments);
			c.currentPiStream!.push({ type: "toolcall_delta", contentIndex: index, delta: event.delta.partial_json, partial: c.turnOutput });
		} else if (event.delta?.type === "signature_delta" && block.type === "thinking") {
			block.thinkingSignature = (block.thinkingSignature ?? "") + event.delta.signature;
		} else {
			debug("processStreamEvent: unhandled content_block_delta type", event.delta?.type);
		}
		return;
	}

	if (event?.type === "content_block_stop") {
		// Same as the delta case: the block was never mirrored, so there is nothing
		// to seal and nothing unmatched about it.
		if (c.childExecutedStreamIndexes.has(event.index)) {
			c.turnSawStreamEvent = true;
			return;
		}
		const index = c.turnBlocks.findIndex((b: any) => b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) {
			debug("processStreamEvent: ignoring unmatched content_block_stop", event.index);
			return;
		}
		c.turnSawStreamEvent = true;
		delete block.index;
		if (block.type === "text") {
			c.currentPiStream!.push({ type: "text_end", contentIndex: index, content: block.text, partial: c.turnOutput });
		} else if (block.type === "thinking") {
			if (c.showNarration) pushThinkingBlock(c, index);
			else c.currentPiStream!.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: c.turnOutput });
		} else if (block.type === "toolCall") {
			c.turnSawToolCall = true;
			block.arguments = mapToolArgs(
				block.name, parsePartialJson(block.partialJson, block.arguments),
			);
			c.updateToolCallArgs(block.id, block.arguments);
			delete block.partialJson;
			c.currentPiStream!.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: c.turnOutput });
		}
		return;
	}

	if (event?.type === "message_delta") {
		c.turnOutput.stopReason = mapStopReason(event.delta?.stop_reason);
		if (event.usage) updateUsage(c.turnOutput, event.usage, model);
		return;
	}

	if (event?.type === "message_stop" && c.turnSawToolCall) {
		// Tool call complete — end this pi stream, disarming any grace timer the
		// MCP-invocation or assistant-boundary path armed. This is the NORMAL end
		// for a tool-use turn: message_delta already delivered the message's real
		// usage just above, so the done event carries correct output tokens. The
		// MCP handler blocks the generator until pi delivers the tool result via
		// the next streamSimple call.
		endToolUseTurn(c);

		// Cursor is updated by the next streamSimple call (tool result delivery path)
		// which sets cursor = context.messages.length with the post-tool-result context.
		return;
	}

	if (event?.type !== "message_stop" && event?.type !== "ping") {
		debug("processStreamEvent: unhandled event type", event?.type);
	}
}

// The SDK always yields `assistant` messages (completed content blocks) after streaming.
// When stream_events already delivered the content, this is a no-op. But after
// resetTurnState (e.g. tool result delivery), if the next turn's assistant message
// arrives before any stream_events, this is the primary content path. Must maintain
// the same stream lifecycle as processStreamEvent — including ending the stream on
// tool_use to prevent deadlock with the MCP handler.
function appendMissingToolUsesFromAssistant(
	assistantMsg: { content?: Array<any>; usage?: Record<string, number | undefined> },
	model: Model<any>,
	customToolNameToPi: Map<string, string>,
): boolean {
	const c = ctx();
	if (!assistantMsg?.content) return false;
	let sawToolUse = false;
	const lateToolUses: Array<{ id: string; toolName: string }> = [];
	for (const block of assistantMsg.content) {
		if (block.type !== "tool_use") continue;
		if (isChildExecutedTool(block.name)) {
			// Not a Pi tool call, so it is NOT a turn boundary either: `sawToolUse`
			// stays false for it and the caller keeps streaming this Pi message. The
			// child neither blocks on Pi nor needs a result from it.
			c.noteChildExecutedToolCall(block.id, block.name);
			debug(`assistant message: child-executed tool ${block.name} [${block.id}] — not mirrored as a Pi tool call`);
			continue;
		}
		if (!isPiToolCall(block.name, customToolNameToPi, c.toolNaming)) {
			c.noteChildResolvedToolCall(block.id, block.name);
			debug(`assistant message: child-resolved tool ${block.name} [${block.id}] — not on the bridge's tool server, not mirrored as a Pi tool call`);
			continue;
		}
		sawToolUse = true;
		const existingIdx = c.turnBlocks.findIndex((b: any) => b.type === "toolCall" && b.id === block.id);
		const name = mapToolName(block.name, customToolNameToPi);
		const mappedArgs = mapToolArgs(name, block.input);
		c.recordToolCall(block.id, name, mappedArgs);
		if (existingIdx < 0 && !c.currentPiStream) {
			// The pi turn already ended without this call: pi will never execute it.
			// Record it so the handler's claim resolves to an explicit undeliverable
			// error (see isUndeliverableToolCall) rather than an unknown-id error or,
			// worse, an indefinite wait. Loud on purpose — this is the signature of
			// a turn cut short under a still-streaming parallel call.
			c.markToolCallUndeliverable(block.id);
			lateToolUses.push({ id: block.id, toolName: name });
		}
		if (existingIdx >= 0) {
			const existing = c.turnBlocks[existingIdx] as any;
			existing.name = name;
			existing.arguments = mappedArgs;
			c.updateToolCallArgs(block.id, mappedArgs);
			if ("partialJson" in existing) {
				delete existing.partialJson;
				delete existing.index;
				c.currentPiStream?.push({ type: "toolcall_end", contentIndex: existingIdx, toolCall: existing, partial: c.turnOutput });
			}
			continue;
		}

		ensureTurnStarted();
		c.turnBlocks.push({
			type: "toolCall", id: block.id,
			name,
			arguments: mappedArgs,
		});
		const idx = c.turnBlocks.length - 1;
		const toolBlock = c.turnBlocks[idx];
		c.currentPiStream?.push({ type: "toolcall_start", contentIndex: idx, partial: c.turnOutput });
		c.currentPiStream?.push({ type: "toolcall_end", contentIndex: idx, toolCall: toolBlock as any, partial: c.turnOutput });
	}
	if (lateToolUses.length > 0) {
		const names = lateToolUses.map((call) => call.toolName);
		debug(`assistant message: ${lateToolUses.length} tool_use block(s) arrived after the pi turn ended — pi cannot execute them: ${names.join(", ")}`);
		diagDump("tool_use_after_pi_turn_end", { count: lateToolUses.length, calls: lateToolUses });
		appendIntegrityEntry("tool_use_after_pi_turn_end", { count: lateToolUses.length, toolNames: names });
	}
	// Only while the stream is still live: the SDK's assistant yields carry the
	// message_start placeholder usage (output ≈ 1–7), and once the done event has
	// delivered turnOutput to pi, overwriting its usage with those placeholders
	// would corrupt the very figure message_delta got right.
	if (assistantMsg.usage && c.turnOutput && c.currentPiStream) updateUsage(c.turnOutput, assistantMsg.usage, model);
	return sawToolUse;
}

/**
 * Record that a child-executed tool call came back, from the SDK's `user` message
 * carrying the child's own `tool_result` blocks.
 *
 * This is the only place the bridge ever OBSERVES one of these results, and it is
 * deliberately observation-only: the result already reached the model inside the
 * child, which is the conversation of record for a bridge turn, so re-delivering
 * it would double it. What the bridge could not do before this existed was say
 * anything true about these calls at all — the Pi transcript claimed they failed
 * and nothing anywhere claimed otherwise.
 *
 * The payload is NEVER logged or recorded, only its shape: a connector result is
 * live account data (mail, messages, documents) and the bridge's debug log sits
 * outside a host app's redaction boundary.
 *
 * Observing it is also what makes the call auditable: each one appends a session
 * `CustomEntry` (connector-audit.ts) so the Pi session records that the call
 * happened, without a content block Pi's agent loop could try to dispatch.
 */
export function noteChildExecutedToolResults(message: SDKMessage): void {
	const c = ctx();
	if (c.childExecutedToolCalls.size === 0 && c.childResolvedCalls.size === 0 && c.connectorCallAudit.size === 0) return;
	const content = (message as SDKMessage & { message?: { content?: unknown } }).message?.content;
	if (!Array.isArray(content)) return;
	for (const block of content) {
		if (block?.type !== "tool_result") continue;
		// Looked up in the query-scoped records, not only in childExecutedToolCalls:
		// that one is cleared at every child message boundary (resetToolTracking),
		// and the result of a call the child ran on its own server can arrive after
		// the next assistant message started (a call issued beside a Pi tool call),
		// which left a call that ran recorded as `unobserved` at teardown.
		const resolved = c.childResolvedCalls.get(block.tool_use_id);
		if (resolved) {
			const outcome = childResolvedOutcome(block);
			const recorded = recordChildResolvedResult(c, block.tool_use_id, outcome);
			debug(`child-resolved tool result: ${resolved.name} [${block.tool_use_id}] outcome=${outcome} recorded=${recorded}`);
			continue;
		}
		const name = c.childExecutedToolCalls.get(block.tool_use_id) ?? c.connectorCallAudit.get(block.tool_use_id)?.name;
		if (!name) continue;
		const isError = block.is_error === true;
		const byteSize = connectorResultByteSize(block.content);
		const audited = recordConnectorCallResult(c, block.tool_use_id, name, isError, byteSize);
		debug(`child-executed tool result: ${name} [${block.tool_use_id}] isError=${isError} byteSize=${byteSize ?? "unknown"} audited=${audited}`);
	}
}

export function processAssistantMessage(message: SDKMessage, model: Model<any>, customToolNameToPi: Map<string, string>): void {
	const c = ctx();
	const assistantMsg = (message as any).message;
	if (!assistantMsg?.content) return;
	updateTurnOutputModel(assistantMsg.model);
	if (c.turnSawStreamEvent) {
		// The SDK yields the completed assistant message BEFORE the stream's
		// message_delta/message_stop on every tool-use turn (measured — this is
		// the norm, not a fallback). Record any tool_use blocks the stream hasn't
		// delivered yet, but do NOT end the pi stream here: message_delta, which
		// arrives tens of ms later, carries the message's real output-token count,
		// and message_stop is the normal turn end. Ending here froze usage at the
		// message_start placeholders (1–7 output tokens per tool turn). The grace
		// timer force-ends the turn if the terminal events never arrive, so pi
		// still gets to execute the tools and unblock the MCP handlers.
		if (appendMissingToolUsesFromAssistant(assistantMsg, model, customToolNameToPi)) {
			c.turnSawToolCall = true;
			scheduleToolUseTurnEnd(c, () => endToolUseTurn(c), "assistant-boundary");
		}
		return;
	}
	// The SDK yields the SAME assistant message more than once (per-block
	// partial copies and the completed message share one id). With stream
	// events, the streamed path already renders content and the duplicates are
	// naturally ignored; on this no-stream-events path each yield used to be
	// re-rendered wholesale — a rate-limited turn printed "You've hit your
	// weekly limit" twice. Same-message yields keep the turn's tracking (a
	// reset mid-message would wipe live tool-claim state) and render only
	// blocks not already rendered.
	const sameMessage = typeof assistantMsg.id === "string" && assistantMsg.id.length > 0 && assistantMsg.id === c.currentMessageId;
	if (!sameMessage) {
		reapStaleQueuedResults(c);
		c.resetToolTracking();
	}
	// The no-stream-events path also sees a message boundary. It is keyed on the
	// message ID rather than trusted blindly, because this branch is ALSO reached
	// for a message whose `message_start` already streamed — any message that
	// produced no content blocks, since `turnSawStreamEvent` only tracks those.
	c.beginChildMessage(assistantMsg.id);
	debug(`processAssistantMessage fallback: ${assistantMsg.content.length} blocks, types=${assistantMsg.content.map((b: any) => b.type).join(",")}${sameMessage ? " (same message re-yield)" : ""}`);
	// Deduped against the WHOLE current turn, not just same-id re-yields: a
	// rejected turn's synthesized error message ("You've hit your weekly limit")
	// arrives as multiple assistant yields whose ids DIFFER or are absent
	// (measured 2026-07-28: one pi message, two byte-identical text blocks), so
	// an id-keyed guard alone still rendered it twice. A model legitimately
	// producing two byte-identical full blocks in one turn is vanishingly rare;
	// rendering such a duplicate once is the better failure mode.
	// A note arrives as thinking and is rendered as text, so a thinking block is
	// looked up among the notes too.
	const alreadyRendered = (type: string, content: string): boolean =>
		c.turnBlocks.some((b: any) => b.type === type
			? (type === "text" ? b.text : b.thinking) === content
			: type === "thinking" && narrationSignatureOf(b) !== undefined && b.text === content);
	for (const block of assistantMsg.content) {
		if (block.type === "text" && block.text) {
			if (alreadyRendered("text", block.text)) continue;
			ensureTurnStarted();
			c.turnBlocks.push({ type: "text", text: block.text });
			const idx = c.turnBlocks.length - 1;
			c.currentPiStream?.push({ type: "text_start", contentIndex: idx, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "text_delta", contentIndex: idx, delta: block.text, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "text_end", contentIndex: idx, content: block.text, partial: c.turnOutput });
		} else if (block.type === "thinking") {
			if (alreadyRendered("thinking", block.thinking ?? "")) continue;
			ensureTurnStarted();
			c.turnBlocks.push({ type: "thinking", thinking: block.thinking ?? "", thinkingSignature: block.signature ?? "" });
			pushThinkingBlock(c, c.turnBlocks.length - 1);
		} else if (block.type === "tool_use") {
			if (isChildExecutedTool(block.name)) {
				// Same as the streamed path: the child owns this call, so it never
				// becomes a Pi tool call and never ends the turn.
				c.noteChildExecutedToolCall(block.id, block.name);
				debug(`processAssistantMessage fallback: child-executed tool ${block.name} [${block.id}] — not mirrored as a Pi tool call`);
				continue;
			}
			if (!isPiToolCall(block.name, customToolNameToPi, c.toolNaming)) {
				c.noteChildResolvedToolCall(block.id, block.name);
				debug(`processAssistantMessage fallback: child-resolved tool ${block.name} [${block.id}] — not on the bridge's tool server, not mirrored as a Pi tool call`);
				continue;
			}
			ensureTurnStarted();
			c.turnSawToolCall = true;
			const mappedName = mapToolName(block.name, customToolNameToPi);
			const mappedArgs = mapToolArgs(mappedName, block.input);
			c.recordToolCall(block.id, mappedName, mappedArgs);
			// A same-message re-yield of an already-mirrored call refreshes its
			// arguments in place — a second toolCall block would make pi dispatch
			// the tool twice.
			const existingIdx = c.turnBlocks.findIndex((b: any) => b.type === "toolCall" && b.id === block.id);
			if (existingIdx >= 0) {
				const existing = c.turnBlocks[existingIdx] as any;
				existing.name = mappedName;
				existing.arguments = mappedArgs;
				c.updateToolCallArgs(block.id, mappedArgs);
				continue;
			}
			c.turnBlocks.push({
				type: "toolCall", id: block.id,
				name: mappedName,
				arguments: mappedArgs,
			});
			const idx = c.turnBlocks.length - 1;
			const toolBlock = c.turnBlocks[idx];
			c.currentPiStream?.push({ type: "toolcall_start", contentIndex: idx, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "toolcall_end", contentIndex: idx, toolCall: toolBlock as any, partial: c.turnOutput });
		} else if (block.type === "fallback") {
			updateTurnOutputModel(block.to?.model);
		} else {
			debug("processAssistantMessage: unhandled block type", block.type);
		}
	}
	if (assistantMsg.usage && c.turnOutput) updateUsage(c.turnOutput, assistantMsg.usage, model);

	// End the stream on tool_use. Immediate (no grace deferral) ON PURPOSE: this
	// branch only runs when NO content blocks streamed for the message, so there
	// is no reason to expect terminal stream events either, and the completed
	// message's own usage — applied just above — is the best figure available.
	if (c.turnSawToolCall && c.currentPiStream && c.turnOutput) {
		endToolUseTurn(c);
	}
}
