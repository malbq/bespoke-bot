// Time is UTC everywhere: in the database, in what the model reads and in what it asks for. A time zone only says what
// a person means by "tomorrow at nine", and how a screen shows an instant; the app does the latter.

/**
 * An instant, to the minute: 2026-12-20T12:00Z. For someone in `timeZone`, the same instant with their offset,
 * 2026-12-20T09:00-03:00, so nobody (a model least of all) has to work out which day it is there.
 */
export function formatTime(ts: number, timeZone?: string | null): string {
	const offset = timeZone ? offsetAt(timeZone, ts) : undefined;
	if (offset === undefined) return `${new Date(ts).toISOString().slice(0, 16)}Z`;
	const [hours, minutes] = offset.slice(1).split(":").map(Number);
	const ahead = (offset.startsWith("-") ? -1 : 1) * (hours * 60 + minutes) * 60_000;
	return `${new Date(ts + ahead).toISOString().slice(0, 16)}${offset}`;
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

/** How far `timeZone` (an IANA name) is from UTC at `ts`, as "-03:00"; undefined when there is no such zone. */
export function offsetAt(timeZone: string, ts: number): string | undefined {
	try {
		const parts = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" }).formatToParts(ts);
		return parts.find((p) => p.type === "timeZoneName")?.value.replace("GMT", "") || "+00:00";
	} catch {
		return undefined;
	}
}
