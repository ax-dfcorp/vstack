// Notes Claude writes for the user between tool calls.
//
// The API returns such a note as plain text when it is short and as a
// `thinking` block when it is longer ("progress updates" in the platform docs),
// so a host that folds thinking hides it. The block says which one it is: its
// signature is base64 of a protobuf message whose header carries a plain label
// (field 2 → field 1 → field 8), "narration" for a note and "thinking" for
// reasoning. That label is not documented. Anything that does not read exactly
// as "narration" (no signature, bytes that do not parse, another label, another
// layout) is reasoning, which is how every block was treated before.
//
// A note reaches Pi as `{ type: "text", text, narrationSignature }`. The text is
// the block's exact text and the signature its exact signature, because a
// session rebuild has to hand Claude the original thinking block back
// (convert.ts).

const NARRATION_LABEL = "narration";
/** The header leads the signature; the encrypted body behind it can be hundreds of kilobytes. A multiple of 4 keeps the base64 cut on a byte boundary. */
const HEADER_BASE64_CHARS = 1024;

function readVarint(bytes: Uint8Array, at: number): { value: number; next: number } | undefined {
	let value = 0;
	let scale = 1;
	for (let i = at; i < bytes.length && i < at + 7; i++) {
		value += (bytes[i] & 0x7f) * scale;
		if (bytes[i] < 0x80) return { value, next: i + 1 };
		scale *= 128;
	}
	return undefined;
}

/** The first length-delimited protobuf field `wanted`, cut at the end of `bytes` when it is longer. */
function readBytesField(bytes: Uint8Array, wanted: number): Uint8Array | undefined {
	let at = 0;
	while (at < bytes.length) {
		const tag = readVarint(bytes, at);
		if (!tag) return undefined;
		const field = Math.floor(tag.value / 8);
		const wireType = tag.value % 8;
		const number = wireType === 0 || wireType === 2 ? readVarint(bytes, tag.next) : undefined;
		if (!number) return undefined;
		if (wireType === 0) {
			at = number.next;
			continue;
		}
		const end = number.next + number.value;
		if (field === wanted) return bytes.subarray(number.next, end);
		at = end;
	}
	return undefined;
}

/** The label a thinking block carries in its signature, or undefined when there is none to read. */
export function thinkingBlockLabel(signature: unknown): string | undefined {
	if (typeof signature !== "string" || !signature) return undefined;
	const envelope = readBytesField(Buffer.from(signature.slice(0, HEADER_BASE64_CHARS), "base64"), 2);
	const header = envelope && readBytesField(envelope, 1);
	const label = header && readBytesField(header, 8);
	return label ? Buffer.from(label).toString("latin1") : undefined;
}

/** The Pi text block for a finished thinking block that is a note for the user; undefined for reasoning and for a note without words. */
export function narrationTextBlock(block: { thinking?: string; thinkingSignature?: string }): { type: "text"; text: string; narrationSignature: string } | undefined {
	const { thinking, thinkingSignature } = block;
	if (!thinking?.trim() || !thinkingSignature || thinkingBlockLabel(thinkingSignature) !== NARRATION_LABEL) return undefined;
	return { type: "text", text: thinking, narrationSignature: thinkingSignature };
}

/** The signature of a Pi text block that was a note, so the original thinking block can be restored. */
export function narrationSignatureOf(block: unknown): string | undefined {
	const signature = (block as { narrationSignature?: unknown } | undefined)?.narrationSignature;
	return typeof signature === "string" && signature ? signature : undefined;
}

/** Env `CLAUDE_BRIDGE_SHOW_NARRATION` (1/0) wins over the `provider.showNarration` setting; on by default. */
export function showNarrationEnabled(setting: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
	const flag = env.CLAUDE_BRIDGE_SHOW_NARRATION?.trim();
	if (flag === "1") return true;
	if (flag === "0") return false;
	return setting !== false;
}
