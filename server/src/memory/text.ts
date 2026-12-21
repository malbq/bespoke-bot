// Small text helpers shared by the memory code.

/** Cuts `text` to at most `max` UTF-8 bytes, on a character boundary, ending in "…" when cut. */
export function truncateBytes(text: string, max: number): string {
	const bytes = Buffer.from(text);
	if (bytes.length <= max) return text;
	const ellipsis = "…";
	let end = max - Buffer.byteLength(ellipsis);
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--; // back off a continuation byte
	return bytes.subarray(0, end).toString() + ellipsis;
}

export const byteLength = (text: string) => Buffer.byteLength(text);
