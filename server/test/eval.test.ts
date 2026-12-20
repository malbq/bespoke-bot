import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decide, type EvalRun, fingerprint } from "../scripts/eval-gate.ts";

const NOW = Date.UTC(2026, 11, 20, 12);
const ran = (hoursAgo: number, print: string, passed: boolean): EvalRun => ({
	at: new Date(NOW - hoursAgo * 3_600_000).toISOString(),
	fingerprint: print,
	passed,
});

describe("the gate of the evaluation with the real model", () => {
	it("gives the same request the same fingerprint, and another to other cases or another model", async () => {
		const cases = { model: "a", cases: [{ answer: /x/ }] };
		const first = await fingerprint(cases);
		assert.equal(await fingerprint(cases), first);
		assert.notEqual(await fingerprint({ ...cases, model: "b" }), first);
		assert.notEqual(await fingerprint({ ...cases, cases: [{ answer: /y/ }] }), first);
	});

	it("runs once for each change, again after a failure, and a few times a day at most", () => {
		assert.equal(decide([], "a", NOW), "run");
		assert.equal(decide([ran(100, "a", true)], "a", NOW), "skip");
		assert.equal(decide([ran(2, "a", true), ran(1, "a", false)], "a", NOW), "run");
		const spent = [ran(5, "a", false), ran(4, "b", false), ran(3, "c", true)];
		assert.equal(decide(spent, "d", NOW), "limit");
		assert.equal(decide(spent, "c", NOW), "skip");
		assert.equal(decide([ran(25, "x", false), ...spent.slice(1)], "d", NOW), "run");
	});
});
