import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { addDuration, formatRange, formatTime, offsetOf, parseDuration, parseInstant } from "../src/time.ts";

const instant = fc.integer({ min: 0, max: 4_000_000_000_000 });

describe("time", () => {
	it("repeats on the clock it was set on: same hour, same day of the month or the month's last", () => {
		const month = parseDuration("P1M");
		const week = parseDuration("p1w");
		assert.ok(month && week);
		// 31 January, 22:00 in São Paulo, which is already 1 February in UTC.
		const start = parseInstant("2027-01-31T22:00-03:00");
		assert.equal(formatTime(addDuration(start, month, 1, -180), -180), "2027-02-28T22:00-03:00");
		assert.equal(formatTime(addDuration(start, month, 2, -180), -180), "2027-03-31T22:00-03:00");
		assert.equal(formatTime(addDuration(start, week, 1, -180), -180), "2027-02-07T22:00-03:00");
		assert.equal(addDuration(start, parseDuration("P1DT12H")!, 3, -180) - start, 3 * 36 * 3_600_000);
		assert.deepEqual(parseDuration("P1DT12H"), { years: 0, months: 0, days: 1, ms: 12 * 3_600_000 });
		for (const bad of ["P", "PT", "P0D", "P1H", "1D", "P1DT", "toda semana"]) assert.equal(parseDuration(bad), undefined, bad);
	});

	it("reads back the instant it writes", async () => {
		await fc.assert(fc.property(instant, (ts) => assert.equal(parseInstant(formatTime(ts)), Math.floor(ts / 60_000) * 60_000)));
	});

	it("writes the same instant on any clock, and knows which clock it was", async () => {
		const clock = fc.integer({ min: -12 * 4, max: 14 * 4 }).map((quarters) => quarters * 15);
		await fc.assert(
			fc.property(instant, clock, (ts, offset) => {
				const minute = Math.floor(ts / 60_000) * 60_000;
				const written = formatTime(minute, offset);
				assert.equal(parseInstant(written), minute);
				assert.equal(offsetOf(written), offset);
				assert.equal(written.slice(0, 16), new Date(minute + offset * 60_000).toISOString().slice(0, 16));
			}),
		);
	});

	it("shortens a range that starts and ends together, or on the same day", () => {
		const start = Date.UTC(2026, 11, 20, 9);
		assert.equal(formatRange(start, start + 59_999), "2026-12-20T09:00Z");
		assert.equal(formatRange(start, start + 60_000), "2026-12-20T09:00Z–09:01Z");
		assert.equal(formatRange(start, start + 86_400_000), "2026-12-20T09:00Z → 2026-12-21T09:00Z");
	});

	it("knows the leap years", () => {
		assert.equal(parseInstant("2028-02-29T00:00Z"), Date.UTC(2028, 1, 29));
		const year = parseDuration("P1Y")!;
		assert.equal(formatTime(addDuration(Date.UTC(2028, 1, 29), year, 1, 0)), "2029-02-28T00:00Z");
		assert.equal(formatTime(addDuration(Date.UTC(2028, 1, 29), year, 4, 0)), "2032-02-29T00:00Z");
	});

	it("repeats for a century at most: past it, a next time may not be a date", () => {
		for (const text of ["P100Y", "P1200M", "PT1M"]) assert.ok(parseDuration(text), text);
		for (const text of ["P101Y", "P1201M", "P99999999999D", "P999999Y", `P${"9".repeat(400)}D`])
			assert.equal(parseDuration(text), undefined, text);
	});

	it("refuses wall time without an offset, and a day that does not exist", () => {
		const bad = ["2026-12-20T09:00", "2026-12-20", "amanhã", "", "2026-13-20T09:00Z", "2026-02-30T09:00Z", "2027-02-29T09:00Z"];
		for (const text of [...bad, "2026-12-20T24:01Z", "2026-12-20T09:60Z", "2026-12-20T09:00+99:00", "x2026-12-20T09:00Z"]) {
			assert.ok(Number.isNaN(parseInstant(text)), text);
			assert.equal(offsetOf(text), undefined, text);
		}
	});
});
