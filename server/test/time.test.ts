import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { addDuration, formatTime, offsetOf, parseDuration, parseInstant } from "../src/time.ts";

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

	it("refuses wall time without an offset", () => {
		for (const text of ["2026-12-20T09:00", "2026-12-20", "amanhã", "", "2026-13-20T09:00Z"]) {
			assert.ok(Number.isNaN(parseInstant(text)), text);
			assert.equal(offsetOf(text), undefined, text);
		}
	});
});
