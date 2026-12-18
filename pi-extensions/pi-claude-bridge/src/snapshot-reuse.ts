// Start a new Claude session on a sibling's recorded system prompt, so the
// prompt cache it wrote is read instead of written again.
//
// The CLI renders the system prompt (claude_code preset + this bridge's append:
// AGENTS.md chain, project-memory index, skills, tool guidance) on a session's
// first request and caches it as one block, after the tool declarations. Any
// byte that differs anywhere in the append makes a new session miss that block
// and write all of it (measured 2026-12-18: a change at the very end of a 110k
// character append read 658 tokens, an identical one read 87,319). The project
// memory index is rewritten by other sessions every few minutes, so two
// sessions in the same folder on the same account and model, started minutes
// apart, usually differ only there: in the two weeks to 2026-12-17, 350 of 1,818
// first requests wrote their whole prefix for that reason alone.
//
// A new session therefore looks for the newest transcript in its own project
// folder of the same Claude account (the folder is per account and per cwd)
// whose first request is younger than the cache lifetime, ran on the same model,
// and declared the same tools. When its recorded append differs from the
// current one only inside parts that keep their order, the new session is
// launched with that recorded append as its system prompt, and the difference
// rides in the first prompt as the same <system_prompt_update> diff a running
// session gets when AGENTS.md or the memory index changes (append-update.ts).
// The model is left with exactly the current text; the transcript records the
// snapshot and the update, so later turns resolve the baseline the usual way.

import { closeSync, openSync, readdirSync, readSync, statSync } from "fs";
import { join } from "path";
import { buildAppendUpdate, storeAppendVersion } from "./append-update.js";
import { debug } from "./debug.js";
import { KEEP_SNAPSHOT_MAX_UPDATE_SHARE, recordedAppendBlock, type PendingAppendUpdate } from "./session-persistence.js";

/** A sibling's first request older than this is not read: the system-prompt cache lives 60 minutes from its last read. */
export const SNAPSHOT_REUSE_MAX_AGE_MS = 55 * 60 * 1000;
/** The first-prompt update may be at most this share of the current append; a larger drift starts from the current text. */
export const SNAPSHOT_REUSE_MAX_UPDATE_SHARE = KEEP_SNAPSHOT_MAX_UPDATE_SHARE;
/** Siblings examined, newest first. */
const MAX_CANDIDATES = 24;
/** Bytes read from the head of a sibling transcript (snapshot ~170 kB, request shape ~330 kB on this Mac). */
const HEAD_BYTES = 4 * 1024 * 1024;
const DEFERRED_PLACEHOLDER = "DeferredToolPlaceholder";
const CONNECTOR_PREFIX = "mcp__claude_ai_";

export interface SiblingHead {
	sessionId: string;
	/** Model of the sibling's session (the CLI's `model` attachment). */
	modelId?: string;
	/** The bridge append of the sibling's first recorded prompt snapshot. */
	append?: string;
	/** Time of the sibling's first API request (its `api-request-shape` record). */
	firstRequestAt?: number;
	/** Tool names the sibling's first request declared. */
	toolNames?: string[];
}

export interface SnapshotReuse {
	/** Append to launch the new session with (the sibling's recorded one). */
	base: string;
	/** Update that brings the model from `base` to the current append; jsonlPath is empty because the session file does not exist yet. */
	update: PendingAppendUpdate;
	sourceSessionId: string;
	ageMs: number;
}

export interface SnapshotReuseOptions {
	projectDir: string;
	current: string;
	modelId: string;
	/** Names the new session offers its tools under (Pi's tools as the SDK sees them). */
	toolNames: Iterable<string>;
	now?: number;
	maxAgeMs?: number;
	maxUpdateShare?: number;
	/** Session ids that are not siblings (the session being rebuilt). */
	excludeSessionIds?: Iterable<string>;
}

/** The records a sibling decision needs, from the first `HEAD_BYTES` of a transcript. Undefined fields were not found there. */
export function readSiblingHead(jsonlPath: string, sessionId: string): SiblingHead {
	const head: SiblingHead = { sessionId };
	let text: string;
	let fd: number | undefined;
	try {
		fd = openSync(jsonlPath, "r");
		const buffer = Buffer.alloc(HEAD_BYTES);
		const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
		text = buffer.subarray(0, read).toString("utf8");
	} catch {
		return head;
	} finally {
		if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
	}
	const lines = text.split("\n");
	// The last line may be cut by the byte limit; it never parses and is skipped.
	for (const line of lines) {
		if (!line) continue;
		const quick = line.slice(0, 200);
		const isAttachment = quick.includes('"attachment"');
		const isShape = quick.includes('"api-request-shape"');
		if (!isAttachment && !isShape) continue;
		let record: any;
		try { record = JSON.parse(line); } catch { continue; }
		if (record?.type === "attachment") {
			const attachment = record.attachment;
			if (attachment?.type === "model" && head.modelId === undefined && typeof attachment.identity?.modelId === "string") head.modelId = attachment.identity.modelId;
			if (attachment?.type === "prompt_snapshot" && head.append === undefined) head.append = recordedAppendBlock(attachment) ?? "";
		} else if (record?.type === "api-request-shape" && head.firstRequestAt === undefined) {
			const at = Date.parse(record.timestamp);
			if (Number.isFinite(at)) head.firstRequestAt = at;
			const tools = record.shape?.tools;
			if (Array.isArray(tools)) head.toolNames = tools.map((tool: any) => tool?.name).filter((name: unknown): name is string => typeof name === "string");
		}
		if (head.modelId !== undefined && head.append !== undefined && head.firstRequestAt !== undefined) break;
	}
	return head;
}

/** Tool names as a comparable key: the CLI's own deferred-tool placeholder and claude.ai connector tools are not Pi's tools and are left out. */
export function toolSetKey(names: Iterable<string>): string {
	return [...new Set(names)].filter((name) => name !== DEFERRED_PLACEHOLDER && !name.startsWith(CONNECTOR_PREFIX)).sort().join("\n");
}

/** Whether a sibling can lend its recorded prompt; the reason when not (for the debug log and tests). */
export function siblingRefusal(head: SiblingHead, options: { modelId: string; toolKey: string; now: number; maxAgeMs: number }): string | undefined {
	if (!head.append) return "no-snapshot";
	if (head.firstRequestAt === undefined || !head.toolNames) return "no-request";
	if (options.now - head.firstRequestAt > options.maxAgeMs) return "too-old";
	if (head.firstRequestAt > options.now) return "future";
	if (head.modelId !== options.modelId) return "model";
	if (toolSetKey(head.toolNames) !== options.toolKey) return "tools";
	return undefined;
}

/**
 * The sibling prompt a new session should start on, or undefined to start on
 * the current append as before: no young sibling with the same model and tools,
 * a sibling whose recorded append already equals the current one (it is shared
 * as it is), or a difference that is not a small, order-keeping part diff.
 */
export function findSnapshotReuse(options: SnapshotReuseOptions): SnapshotReuse | undefined {
	const now = options.now ?? Date.now();
	const maxAgeMs = options.maxAgeMs ?? SNAPSHOT_REUSE_MAX_AGE_MS;
	const maxUpdateShare = options.maxUpdateShare ?? SNAPSHOT_REUSE_MAX_UPDATE_SHARE;
	const excluded = new Set(options.excludeSessionIds ?? []);
	let entries: { sessionId: string; path: string; mtimeMs: number }[];
	try {
		entries = readdirSync(options.projectDir)
			.filter((name) => name.endsWith(".jsonl"))
			.map((name) => {
				const path = join(options.projectDir, name);
				try { return { sessionId: name.slice(0, -".jsonl".length), path, mtimeMs: statSync(path).mtimeMs }; } catch { return undefined; }
			})
			.filter((entry): entry is { sessionId: string; path: string; mtimeMs: number } => entry !== undefined && !excluded.has(entry.sessionId) && now - entry.mtimeMs <= maxAgeMs)
			.sort((a, b) => b.mtimeMs - a.mtimeMs)
			.slice(0, MAX_CANDIDATES);
	} catch {
		return undefined;
	}
	const toolKey = toolSetKey(options.toolNames);
	const eligible: SiblingHead[] = [];
	const refusals: string[] = [];
	for (const entry of entries) {
		const head = readSiblingHead(entry.path, entry.sessionId);
		const refusal = siblingRefusal(head, { modelId: options.modelId, toolKey, now, maxAgeMs });
		if (refusal) { refusals.push(`${entry.sessionId.slice(0, 8)}:${refusal}`); continue; }
		// One sibling already holds exactly this text: the plain launch shares it.
		if (head.append === options.current) {
			debug(`snapshot-reuse: sibling ${entry.sessionId.slice(0, 8)} recorded the current append; launching as is`);
			return undefined;
		}
		eligible.push(head);
	}
	// Newest first-request first: its cache entry is the most recently written or read.
	eligible.sort((a, b) => b.firstRequestAt! - a.firstRequestAt!);
	for (const head of eligible) {
		const { block, mode } = buildAppendUpdate(head.append, options.current);
		if (mode !== "diff") { refusals.push(`${head.sessionId.slice(0, 8)}:full-update`); continue; }
		if (block.length > options.current.length * maxUpdateShare) { refusals.push(`${head.sessionId.slice(0, 8)}:update-${block.length}`); continue; }
		const version = /version="([0-9a-f]+)"/.exec(block)?.[1];
		if (!version) continue;
		// The diff names only its version; keep the text so later turns resolve it.
		storeAppendVersion(options.current);
		const ageMs = now - head.firstRequestAt!;
		debug(`snapshot-reuse: starting on sibling ${head.sessionId.slice(0, 8)}'s recorded append (${Math.round(ageMs / 1000)}s old), delivering a ${block.length}-char update of ${options.current.length}`);
		return { base: head.append!, update: { block, mode, version, jsonlPath: "" }, sourceSessionId: head.sessionId, ageMs };
	}
	if (refusals.length > 0) debug(`snapshot-reuse: no sibling prompt reused (${refusals.slice(0, 12).join(", ")})`);
	return undefined;
}

/** Env `CLAUDE_BRIDGE_SNAPSHOT_REUSE` (1/0) wins over the `provider.snapshotReuse` setting; on by default. */
export function snapshotReuseEnabled(setting: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
	const flag = env.CLAUDE_BRIDGE_SNAPSHOT_REUSE?.trim();
	if (flag === "1") return true;
	if (flag === "0") return false;
	return setting !== false;
}
