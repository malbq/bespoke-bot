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
	const m = /^(\d{4}-\d{2}-(\d{2}))[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:\d{2})$/i.exec(text.trim());
	// Date takes 30 February as 2 March: a day that does not exist is no instant.
	if (m === null || new Date(`${m[1]}T00:00Z`).getUTCDate() !== Number(m[2])) return Number.NaN;
	return Date.parse(`${m[1]}T${m[3]}${m[4]}`);
}

/** The offset an ISO 8601 instant was written with, in minutes; undefined when it is no instant. */
export function offsetOf(text: string): number | undefined {
	if (Number.isNaN(parseInstant(text))) return undefined;
	const m = /([+-])(\d{2}):(\d{2})$/.exec(text.trim());
	return m === null ? 0 : (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

/** A repeat interval: ISO 8601 duration of whole units, as P1D, P1W, P1M, PT6H or P1DT12H. */
type Duration = { years: number; months: number; days: number; ms: number };

/** A longer repeat is a mistake, and its next time may be past what a date holds. */
const LONGEST_MS = 100 * 12 * 31 * 86_400_000;

/** The duration of an ISO 8601 text of whole units; undefined for anything else, for zero, or for over a century. */
export function parseDuration(text: string): Duration | undefined {
	const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/i.exec(text.trim());
	if (m === null || text.trim().toUpperCase().endsWith("T")) return undefined;
	const [y, mo, w, d, h, mi] = m.slice(1).map((v) => Number(v ?? 0));
	const duration = { years: y ?? 0, months: mo ?? 0, days: (w ?? 0) * 7 + (d ?? 0), ms: ((h ?? 0) * 60 + (mi ?? 0)) * 60_000 };
	const length = ((duration.years * 12 + duration.months) * 31 + duration.days) * 86_400_000 + duration.ms;
	return length > 0 && length <= LONGEST_MS ? duration : undefined;
}

/**
 * `start` plus `times` the duration, on the clock of `offset` minutes: a month later is the same day of the month
 * there (or the month's last day, when it is shorter), at the same hour.
 */
export function addDuration(start: number, duration: Duration, times: number, offset: number): number {
	const wall = new Date(start + offset * 60_000);
	const month = wall.getUTCMonth() + (duration.years * 12 + duration.months) * times;
	const lastDay = new Date(Date.UTC(wall.getUTCFullYear(), month + 1, 0)).getUTCDate();
	const moved = Date.UTC(
		wall.getUTCFullYear(),
		month,
		Math.min(wall.getUTCDate(), lastDay),
		wall.getUTCHours(),
		wall.getUTCMinutes(),
		wall.getUTCSeconds(),
		wall.getUTCMilliseconds(),
	);
	return moved - offset * 60_000 + (duration.days * 86_400_000 + duration.ms) * times;
}
