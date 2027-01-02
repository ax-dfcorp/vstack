// Pure pi→Anthropic message conversion helpers.
// Extracted so they can be tested without pulling in the full extension runtime.

import type { Message as PiMessage } from "@earendil-works/pi-ai";
import type { ContentBlock, Message as SessionMessage } from "cc-session-io";
import { pascalCase } from "change-case";
import { isChildExecutedTool } from "./connectors.js";
import { narrationSignatureOf } from "./narration.js";

export const PROVIDER_ID = "pi-claude";
export const LEGACY_PROVIDER_ID = "claude-bridge";

export function isClaudeProvider(provider: unknown): boolean {
	return provider === PROVIDER_ID || provider === LEGACY_PROVIDER_ID;
}

export const PI_TO_SDK_TOOL_NAME: Record<string, string> = {
	read: "Read", write: "Write", edit: "Edit", bash: "Bash",
};

export function sanitizeToolId(id: string, cache: Map<string, string>): string {
	const existing = cache.get(id);
	if (existing) return existing;
	const clean = id.replace(/[^a-zA-Z0-9_-]/g, "_");
	cache.set(id, clean);
	return clean;
}

export function mapPiToolNameToSdk(name: string, customToolNameToSdk?: Map<string, string>): string {
	if (!name) return "";
	// A claude.ai connector name is ALREADY the child's own tool id — the child
	// owns that namespace natively. PascalCasing it invented an alias
	// (`mcp__claude_ai_Slack__slack_search_channels` →
	// `McpClaudeAiSlackSlackSearchChannels`) that appeared in the child's
	// projected history, so the model imitated it on the next turn and got a
	// real `Tool ... not found` from the MCP dispatcher before retrying the
	// canonical name — one wasted round-trip per affected call (memsira#320).
	//
	// Connector names stopped reaching this function at all once they stopped
	// being mirrored as Pi tool calls (isChildExecutedTool), so this is the
	// belt to that braces: LEGACY Pi history recorded before that fix still
	// carries them, and a rebuild would still project the alias.
	if (isChildExecutedTool(name)) return name;
	const normalized = name.toLowerCase();
	if (customToolNameToSdk) {
		const mapped = customToolNameToSdk.get(name) ?? customToolNameToSdk.get(normalized);
		if (mapped) return mapped;
	}
	if (PI_TO_SDK_TOOL_NAME[normalized]) return PI_TO_SDK_TOOL_NAME[normalized];
	return pascalCase(name);
}

export function messageContentToText(
	content: string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	let hasText = false;
	for (const block of content) {
		if (block.type === "text" && block.text) { parts.push(block.text); hasText = true; }
		else if (block.type !== "text" && block.type !== "image") { parts.push(`[${block.type}]`); }
	}
	return hasText ? parts.join("\n") : "";
}

function imageBlockToAnthropic(block: { data?: string; mimeType?: string }): ContentBlock | undefined {
	if (!block.data || !block.mimeType) return undefined;
	return { type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } } as ContentBlock;
}

// Rebuilt history must serialize the way the Claude Code CLI recorded the
// same turn natively, or the prompt-cache prefix diverges at the first
// difference and every later token is re-written (2x the input price on a
// 1-hour cache). Natively, a successful MCP tool result is an ARRAY of text
// blocks and an error result is a plain string; `is_error` is present only
// when true. Mirror that shape here.
function toolResultContentToAnthropic(
	content: string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
	isError = false,
): string | ContentBlock[] {
	if (typeof content === "string") return isError ? content : content ? [{ type: "text", text: content }] : "";
	if (!Array.isArray(content)) return "";
	const blocks: ContentBlock[] = [];
	for (const block of content) {
		if (block.type === "text" && block.text) {
			blocks.push({ type: "text", text: block.text });
		} else if (block.type === "image") {
			const image = imageBlockToAnthropic(block);
			if (image) blocks.push(image);
		} else if (block.type) {
			blocks.push({ type: "text", text: `[${block.type}]` });
		}
	}
	if (blocks.length === 0) return "";
	if (isError && blocks.every((block) => block.type === "text")) return blocks.map((block) => (block as { text: string }).text).join("\n");
	return blocks;
}

/** `is_error` only when true, matching the CLI's native tool_result records. */
function toolResultErrorFlag(msg: PiMessage): { is_error: true } | Record<string, never> {
	return (msg as { isError?: boolean }).isError === true ? { is_error: true } : {};
}

// mapToolArgs adds `timeout: 120` to bash calls the model issued without one
// (pi's bash has no default). The CLI recorded the model's ORIGINAL input, so a
// rebuild has to drop that injected default again or the tool_use block
// differs from the native record. A model-chosen 120 is indistinguishable and
// is dropped too; that only affects the replayed history, never execution.
export const INJECTED_BASH_TIMEOUT = 120;
export function stripInjectedToolArgs(toolName: string, args: Record<string, unknown> | undefined): Record<string, unknown> {
	const input = { ...(args ?? {}) };
	if (toolName.toLowerCase() === "bash" && input.timeout === INJECTED_BASH_TIMEOUT) delete input.timeout;
	return input;
}

function assistantProvenancePrefix(msg: PiMessage): string | undefined {
	if (msg.role !== "assistant") return undefined;
	const provider = typeof (msg as any).provider === "string" ? (msg as any).provider : undefined;
	const model = typeof (msg as any).model === "string" ? (msg as any).model : undefined;
	const api = typeof (msg as any).api === "string" ? (msg as any).api : undefined;
	if (!provider && !model && !api) return undefined;
	if (isClaudeProvider(provider) || api === "anthropic") return undefined;
	return `[Prior Pi assistant response from ${provider ?? api ?? "unknown-provider"}${model ? `/${model}` : ""}]\n`;
}

function userMessageToAnthropic(msg: PiMessage): SessionMessage {
	if (typeof msg.content === "string") return { role: "user", content: msg.content || "[empty]" };
	if (Array.isArray(msg.content)) {
		const parts = [];
		for (const block of msg.content) {
			if (block.type === "text" && block.text) parts.push({ type: "text", text: block.text });
			else if (block.type === "image" && block.data && block.mimeType) parts.push(imageBlockToAnthropic(block));
		}
		const kept = parts.filter(Boolean) as ContentBlock[];
		return { role: "user", content: kept.length ? kept : "[image]" };
	}
	return { role: "user", content: "[empty]" };
}

function toolResultToAnthropicBlock(msg: PiMessage, sanitizedIds: Map<string, string>): ContentBlock {
	const isError = (msg as { isError?: boolean }).isError === true;
	const content = toolResultContentToAnthropic(msg.content as string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>, isError);
	return {
		type: "tool_result",
		tool_use_id: sanitizeToolId((msg as { toolCallId: string }).toolCallId, sanitizedIds),
		content: content || "",
		...toolResultErrorFlag(msg),
	} as ContentBlock;
}

function hasToolUse(msg: PiMessage): boolean {
	return msg.role === "assistant" && Array.isArray(msg.content) && msg.content.some((block) => block.type === "toolCall");
}

function emptyAssistantPlaceholder(msg: PiMessage): string {
	const stopReason = (msg as { stopReason?: unknown }).stopReason;
	const errorMessage = (msg as { errorMessage?: unknown }).errorMessage;
	if (
		stopReason === "aborted" ||
		(typeof errorMessage === "string" && /\babort(?:ed)?\b/i.test(errorMessage))
	) {
		return "[Previous assistant turn was interrupted before responding]";
	}
	return "[incompatible content omitted]";
}

/** Convert pi message array to Anthropic API format. */
export function convertPiMessages(
	messages: PiMessage[],
	customToolNameToSdk?: Map<string, string>,
): { anthropicMessages: SessionMessage[]; sanitizedIds: Map<string, string> } {
	const anthropicMessages = [];
	const sanitizedIds = new Map();

	const pushToolResultGroup = (toolMessages: PiMessage[]): void => {
		if (toolMessages.length === 0) return;
		anthropicMessages.push({
			role: "user",
			content: toolMessages.map((toolMsg) => {
				const isError = (toolMsg as { isError?: boolean }).isError === true;
				const content = toolResultContentToAnthropic(toolMsg.content as string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>, isError);
				return {
					type: "tool_result",
					tool_use_id: sanitizeToolId((toolMsg as { toolCallId: string }).toolCallId, sanitizedIds),
					content: content || "",
					...toolResultErrorFlag(toolMsg),
				};
			}),
		});
	};

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg.role === "user") {
			anthropicMessages.push(userMessageToAnthropic(msg));
		} else if (msg.role === "assistant") {
			const content = Array.isArray(msg.content) ? msg.content : [];
			const blocks = [];
			const provenance = assistantProvenancePrefix(msg);
			if (provenance) blocks.push({ type: "text", text: provenance });
			const isAnthropicProvider = isClaudeProvider(msg.provider) || msg.api === "anthropic";
			for (const block of content) {
				if (block.type === "text" && block.text) {
					// A note shown to the user as text was a signed thinking block
					// (narration.ts); Claude gets that exact block back.
					const note = isAnthropicProvider ? narrationSignatureOf(block) : undefined;
					blocks.push(note ? { type: "thinking", thinking: block.text, signature: note } : { type: "text", text: block.text });
				} else if (block.type === "thinking") {
					const sig = block.thinkingSignature;
					if (isAnthropicProvider && sig) {
						blocks.push({ type: "thinking", thinking: block.thinking ?? "", signature: sig });
					}
				} else if (block.type === "toolCall") {
					const toolName = mapPiToolNameToSdk(block.name, customToolNameToSdk);
					blocks.push({ type: "tool_use", id: sanitizeToolId(block.id, sanitizedIds), name: toolName, input: stripInjectedToolArgs(block.name, block.arguments) });
				}
			}
			if (!blocks.length) blocks.push({ type: "text", text: emptyAssistantPlaceholder(msg) });
			anthropicMessages.push({ role: "assistant", content: blocks });

			// Pi may inject steer/followUp user messages between parallel tool
			// results, while runtime extraction treats every toolResult after the
			// assistant (until the next assistant) as one turn. Claude history must
			// put all tool_result blocks immediately after the tool_use assistant;
			// replay interleaved user text only after that grouped result message.
			if (hasToolUse(msg)) {
				const toolMessages: PiMessage[] = [];
				const interleavedUsers: PiMessage[] = [];
				let j = i + 1;
				for (; j < messages.length; j++) {
					const next = messages[j];
					if (next.role === "assistant") break;
					if (next.role === "toolResult") toolMessages.push(next);
					else if (next.role === "user") interleavedUsers.push(next);
					else break;
				}
				if (toolMessages.length > 0) {
					pushToolResultGroup(toolMessages);
					for (const userMsg of interleavedUsers) anthropicMessages.push(userMessageToAnthropic(userMsg));
					i = j - 1;
				}
			}
		} else if (msg.role === "toolResult") {
			const blocks: ContentBlock[] = [];
			for (; i < messages.length; i++) {
				const toolMsg = messages[i];
				if (toolMsg.role !== "toolResult") { i--; break; }
				blocks.push(toolResultToAnthropicBlock(toolMsg, sanitizedIds));
			}
			anthropicMessages.push({ role: "user", content: blocks });
		}
	}

	return { anthropicMessages, sanitizedIds };
}
