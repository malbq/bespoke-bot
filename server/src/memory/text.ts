// Small text helpers shared by the memory code.

/** Cuts `text` to at most `max` UTF-8 bytes, on a character boundary, ending in "…" when cut. */
export function truncateBytes(text: string, max: number): string {
	const bytes = Buffer.from(text);
	if (bytes.length <= max) return text;
	const ellipsis = "…";
	let end = max - Buffer.byteLength(ellipsis);
	while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--; // back off a continuation byte
	return bytes.subarray(0, end).toString() + ellipsis;
}

export const byteLength = (text: string) => Buffer.byteLength(text);

const pad = (n: number) => String(n).padStart(2, "0");

/** Local time, as the people in the chat read it. */
export function formatTime(ts: number, timeZone: string): string {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(new Date(ts));
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
	return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

export function formatRange(first: number, last: number, timeZone: string): string {
	const a = formatTime(first, timeZone);
	const b = formatTime(last, timeZone);
	if (a === b) return a;
	return a.slice(0, 10) === b.slice(0, 10) ? `${a}–${b.slice(11)}` : `${a} → ${b}`;
}

export { pad };
