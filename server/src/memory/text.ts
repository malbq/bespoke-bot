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

/** Milliseconds `timeZone` is ahead of UTC at `ts`. */
function zoneOffset(ts: number, timeZone: string): number {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		second: "numeric",
		hourCycle: "h23",
	}).formatToParts(new Date(ts));
	const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
	const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
	return asUtc - Math.floor(ts / 1000) * 1000;
}

/**
 * Parses an ISO 8601 date or date-time. One with `Z` or an offset is absolute; without, it is wall time in `timeZone`
 * (a bare date is its midnight). NaN when it does not parse.
 */
export function parseLocalTime(text: string, timeZone: string): number {
	const s = text.trim();
	if (/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) return Date.parse(s);
	const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
	if (m === null) return Number.NaN;
	const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
	if (Number.isNaN(wall)) return wall;
	// Two passes settle the offset across a DST change.
	let ts = wall - zoneOffset(wall, timeZone);
	ts = wall - zoneOffset(ts, timeZone);
	return ts;
}
