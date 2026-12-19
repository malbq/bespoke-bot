// Every time that leaves or enters the program as text is ISO 8601 with `Z` or an offset; inside and in the database it
// is a UTC timestamp in milliseconds. There are no time zones: a person's message brings the offset it was written in,
// which says what "tomorrow at nine" means, and the app shows every instant in its own local time.

/**
 * An instant, to the minute: 2026-12-20T12:00Z. With `offset`, in minutes, the same instant on that person's clock,
 * 2026-12-20T09:00-03:00, so nobody (a model least of all) has to work out which day it is there.
 */
export function formatTime(ts: number, offset?: number | null): string {
	const wall = new Date(ts + (offset ?? 0) * 60_000).toISOString().slice(0, 16);
	if (offset == null) return `${wall}Z`;
	const pad = (n: number) => String(n).padStart(2, "0");
	const size = Math.abs(offset);
	return `${wall}${offset < 0 ? "-" : "+"}${pad(Math.floor(size / 60))}:${pad(size % 60)}`;
}

export function formatRange(first: number, last: number): string {
	const a = formatTime(first);
	const b = formatTime(last);
	if (a === b) return a;
	return a.slice(0, 10) === b.slice(0, 10) ? `${a}–${b.slice(11)}` : `${a} → ${b}`;
}

/** The instant of an ISO 8601 date-time with `Z` or an offset. NaN for anything else: wall time alone is no instant. */
export function parseInstant(text: string): number {
	const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:\d{2})$/i.exec(text.trim());
	return m === null ? Number.NaN : Date.parse(`${m[1]}T${m[2]}${m[3]}`);
}

/** The offset an ISO 8601 instant was written with, in minutes; undefined when it is no instant. */
export function offsetOf(text: string): number | undefined {
	if (Number.isNaN(parseInstant(text))) return undefined;
	const m = /([+-])(\d{2}):(\d{2})$/.exec(text.trim());
	return m === null ? 0 : (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}
