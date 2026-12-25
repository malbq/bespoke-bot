// Reminders and routines: as the bot sets them in the chat, and their timer alone, on a clock the test moves.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import * as fc from "fast-check";
import { openDb } from "../src/db.ts";
import { nextTime, type Reminder, Reminders } from "../src/reminders.ts";
import { addDuration, parseDuration, parseInstant } from "../src/time.ts";
import { atEnd, type Rig, recording, reports, rig, stoppedClock, tempDir, toolResults, until } from "./rig.ts";

const toolUse = { stopReason: "toolUse" } as const;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ts: number) => new Date(ts).toISOString();

describe("in the chat", () => {
	/** The bot, asked for something, makes these calls; returns what the tools answered, with `!` before an error. */
	async function calls(r: Rig, ...made: Record<string, unknown>[]) {
		let results: string[] = [];
		r.faux.setResponses([
			fauxAssistantMessage(
				made.map(({ tool = "reminder_create", ...args }) => fauxToolCall(String(tool), args as Record<string, never>)),
				toolUse,
			),
			(context) => {
				results = toolResults(context).map((result) => `${result.isError ? "! " : ""}${result.text}`);
				return fauxAssistantMessage("Feito.");
			},
		]);
		await r.ask("ana", "cuida disso?");
		return results;
	}
	/** How each one that went out was measured. */
	const measured = async (r: Rig) =>
		(await r.db.all<{ detail: string }>("SELECT detail FROM obs_events WHERE kind = 'reminder'")).map((e) => e.detail);
	const rows = async (r: Rig) =>
		(await r.db.all<{ at: number; text: string; status: string }>("SELECT at, text, status FROM chat_reminders ORDER BY id")).map((x) => ({
			...x,
		}));

	it("a reminder goes out at its time, and the bot knows it did", async (t) => {
		const clock = stoppedClock();
		const r = await rig(t, { now: clock.now });
		await r.core.recover();
		await calls(r, { at: iso(clock.now() + 20), text: "Ana: tomar água" });
		assert.deepEqual(await r.answers(), ["Feito."], "before its time");
		clock.advance(20);
		await until(async () => (await rows(r))[0]!.status === "sent");
		assert.deepEqual(await r.answers(), ["Feito.", "⏰ Ana: tomar água"]);
		assert.deepEqual(await measured(r), ["lembrete 1, atraso 0 ms"]);
		assert.match(r.seen.at(-1)!.id, /^lembrete:1:/);

		const prompts: string[] = [];
		r.faux.setResponses([recording(prompts, "Sim.")]);
		await r.ask("ana", "você me lembrou?");
		assert.match(prompts[0]!, /\[Bot · [^\]]*\] \(lembrete enviado por você\) Ana: tomar água/);
	});

	it("a routine is a request to the bot, who answers it in the chat, and comes back", async (t) => {
		const clock = stoppedClock();
		const r = await rig(t, { now: clock.now });
		await r.core.recover();
		// Written on a São Paulo clock.
		const at = iso(clock.now() + 20 - 3 * HOUR).replace("Z", "-03:00");
		const [set] = await calls(r, { at, text: "Mandar à Ana o resumo", task: true, every: "pt1h" });
		assert.match(set!, /^Rotina 1 marcado para .*, repetindo a cada PT1H\.$/);
		const prompts: string[] = [];
		r.faux.setResponses([recording(prompts, "Ana, o resumo: tudo certo.")]);
		clock.advance(1_000);
		await until(async () => (await rows(r))[0]!.at > parseInstant(at));
		await r.idle();
		assert.match(prompts[0]!, /\[Bot · [^\]]+-03:00\] \(rotina 1, marcada por você\) Mandar à Ana o resumo"/);
		assert.deepEqual(await measured(r), ["rotina 1, atraso 980 ms"]);
		// The request itself does not show in the chat.
		assert.deepEqual(await r.answers(), ["Feito.", "Ana, o resumo: tudo certo."]);
		assert.deepEqual(await rows(r), [{ at: parseInstant(at) + HOUR, text: "Mandar à Ana o resumo", status: "pending" }]);
	});

	it("a routine the model fails at is told in the chat, and measured, as a person's message", async (t) => {
		const clock = stoppedClock();
		const r = await rig(t, { now: clock.now });
		await r.core.recover();
		await calls(r, { at: iso(clock.now() + 20), text: "Mandar o resumo", task: true });
		r.faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "400" })));
		clock.advance(20);
		await until(async () => (await r.answers()).length === 2, "the notice");
		assert.deepEqual(await r.answers(), ["Feito.", "Não consegui responder: o modelo falhou."]);
		assert.match(r.errors.take().join(), /run for rotina:1:\d+ ended without an answer: model_error/);
		const { outcome } = (await r.db.get<{ outcome: string }>("SELECT outcome FROM obs_answers WHERE message LIKE 'rotina:1:%'"))!;
		assert.equal(outcome, "model_error");
	});

	it("one that came due while the service was down goes out at the next start, once, and a cancelled one does not", async (t) => {
		const clock = stoppedClock();
		const first = await rig(t, { now: clock.now });
		const at = iso(clock.now() + HOUR);
		await calls(first, { at, text: "atrasado" }, { at, text: "desistiu" });
		assert.deepEqual(await calls(first, { tool: "reminder_cancel", id: 2 }, { tool: "reminder_cancel", id: 2 }), [
			"Lembrete 2 cancelado.",
			"! Não há lembrete pendente 2.",
		]);
		await first.close();
		clock.advance(2 * HOUR);

		for (let start = 1; start <= 2; start++) {
			const r = await rig(t, { path: first.path, now: clock.now });
			await r.core.recover();
			await until(async () => (await rows(r))[0]!.status === "sent");
			assert.deepEqual(await r.answers(), ["Feito.", "Feito.", "⏰ atrasado"], `start ${start}`);
			await r.close();
		}
	});

	it("only an instant yet to come is a time, and only an interval of an hour or more repeats", async (t) => {
		const clock = stoppedClock();
		const r = await rig(t, { now: clock.now });
		const text = "x";
		const at = iso(clock.now() + HOUR);
		const answers = await calls(
			r,
			{ at: "2099-01-01T09:00", text },
			{ at: "2027-02-30T09:00Z", text },
			{ at: iso(clock.now()), text },
			{ at, text, every: "PT59M" },
			{ at, text, every: "toda hora" },
			{ at, text, every: "P999999Y" },
			{ at, text, every: "P99999999999D" },
			{ at: "2099-01-01T09:00-03:00", text: "com fuso" },
		);
		for (const [i, wanted] of [
			/^! Data inválida/,
			/^! Data inválida/,
			/^! Esse horário já passou/,
			/^! O intervalo mínimo é de 1 hora/,
			/^! Intervalo inválido/,
			/^! Intervalo inválido/,
			/^! Intervalo inválido/,
			/^Lembrete 1 marcado para 2099-01-01T12:00Z\.$/,
		].entries())
			assert.match(answers[i]!, wanted, `call ${i}`);
		assert.deepEqual(await rows(r), [{ at: Date.UTC(2099, 0, 1, 12), text: "com fuso", status: "pending" }]);
	});

	it("times are on the clock of who asks", async (t) => {
		const r = await rig(t);
		assert.deepEqual(await calls(r, { tool: "reminder_list" }), ["Nenhum lembrete pendente."]);
		const at = "2099-01-01T12:00Z";
		await calls(r, { at, text: "médico" }, { at, text: "resumo", task: true, every: "P1W" });
		let listed = "";
		const prompts: string[] = [];
		r.faux.setResponses([
			recording(prompts, fauxToolCall("reminder_list", {}), toolUse),
			(context) => {
				listed = toolResults(context)[0]!.text;
				return fauxAssistantMessage("Dois.");
			},
		]);
		const asked = { id: "fuso", author: String((await r.chatlog.person("ana"))!.id), text: "quais?", utc_offset: -180 };
		await r.core.receive((await r.chatlog.append({ ...asked, ts: Date.UTC(2026, 11, 20, 1, 30) })).message);
		await r.idle();
		assert.match(prompts[0]!, /\[ana · 2026-12-19T22:30-03:00\] quais\?/);
		assert.equal(listed, "1 · 2099-01-01T09:00-03:00 · lembrete · médico\n2 · 2099-01-01T09:00-03:00 · rotina · a cada P1W · resumo");
	});
});

describe("the timer", () => {
	const MINUTE = 60_000;
	/** Reminders alone, over timers and a clock that `pass` moves together. `fired` says what went out. */
	async function timer(t: TestContext, fire: (r: Reminder) => Promise<void> | void = () => {}) {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const clock = stoppedClock();
		const db = await openDb(join(await tempDir(t), "bot.sqlite"));
		atEnd(t, () => db.close());
		const errors = reports(t);
		const fired: string[] = [];
		const reminders = new Reminders({
			db,
			now: clock.now,
			report: errors.report,
			fire: async (r) => {
				fired.push(r.text);
				await fire(r);
			},
		});
		atEnd(t, () => reminders.close());
		/** A turn of the event loop does not wait for the database: a few do. */
		const settle = async () => {
			for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
		};
		const pass = async (ms: number) => {
			clock.advance(ms);
			t.mock.timers.tick(ms);
			await settle();
		};
		return { clock, db, errors, fired, reminders, pass, settle };
	}

	it("sends each at its time, the first ones first", async (t) => {
		const { clock, fired, reminders, pass } = await timer(t);
		reminders.start();
		await reminders.add("b", clock.now() + 30_000, "depois");
		await reminders.add("a", clock.now() + 10_000, "antes");
		await pass(9_999);
		assert.deepEqual(fired, []);
		await pass(1);
		assert.deepEqual(fired, ["antes"]);
		await pass(20_000);
		assert.deepEqual(fired, ["antes", "depois"]);
		assert.deepEqual(await reminders.pending(), []);
	});

	it("does nothing before the start", async (t) => {
		const { clock, fired, reminders, pass } = await timer(t);
		await reminders.add("a", clock.now() + 1, "cedo");
		await pass(MINUTE);
		assert.deepEqual(fired, []);
		reminders.start();
		await pass(0);
		assert.deepEqual(fired, ["cedo"]);
	});

	it("notices within a minute that the clock jumped", async (t) => {
		const { clock, fired, reminders, pass } = await timer(t);
		reminders.start();
		await reminders.add("a", clock.now() + 5 * HOUR, "longe");
		clock.advance(5 * HOUR);
		await pass(MINUTE);
		assert.deepEqual(fired, ["longe"]);
	});

	it("keeps one reminder for a request that repeats", async (t) => {
		const { clock, reminders } = await timer(t);
		const first = await reminders.add("a", clock.now() + HOUR, "um");
		assert.deepEqual(await reminders.add("a", clock.now() + 2 * HOUR, "outro"), first);
		assert.equal((await reminders.pending()).length, 1);
	});

	it("tries again a minute after a failure, without holding the others back", async (t) => {
		let broken = true;
		const { clock, errors, fired, reminders, pass } = await timer(t, (r) => {
			if (r.text === "ruim" && broken) throw new Error("sem banco");
		});
		await reminders.add("a", clock.now(), "ruim");
		await reminders.add("b", clock.now(), "bom");
		reminders.start();
		await pass(0);
		assert.deepEqual(fired, ["ruim", "bom"]);
		assert.deepEqual(errors.take(), ["reminder 1 was not delivered sem banco"]);
		broken = false;
		await pass(MINUTE - 1);
		assert.equal(fired.length, 2);
		await pass(1);
		assert.deepEqual(fired, ["ruim", "bom", "ruim"]);
		assert.deepEqual(await reminders.pending(), []);
	});

	it("stops with a routine cancelled while it went out", async (t) => {
		const { clock, fired, reminders, pass } = await timer(t, async (r) => void (await reminders.cancel(r.id)));
		await reminders.add("a", clock.now(), "resumo", { task: true, every: "PT1H" });
		reminders.start();
		await pass(0);
		await pass(2 * HOUR);
		assert.deepEqual(fired, ["resumo"]);
	});

	it("waits, to close, for the one going out, and sends no other", async (t) => {
		const held = Promise.withResolvers<void>();
		const { clock, fired, reminders, pass } = await timer(t, () => held.promise);
		await reminders.add("a", clock.now(), "um");
		await reminders.add("b", clock.now(), "dois");
		reminders.start();
		await pass(0);
		let closed = false;
		const closing = reminders.close().then(() => (closed = true));
		await pass(MINUTE);
		assert.equal(closed, false);
		held.resolve();
		await closing;
		await pass(MINUTE);
		assert.deepEqual(fired, ["um"]);
		assert.deepEqual(
			(await reminders.pending()).map((r) => r.text),
			["dois"],
		);
	});
});

describe("a repeat", () => {
	it("goes to its next time after a long stop, without the ones it missed", () => {
		const first = Date.UTC(2027, 0, 4, 12);
		const weekly: Reminder = { id: 1, at: first, text: "", task: 1, every: "P1W", first_at: first, utc_offset: -180 };
		assert.equal(nextTime(weekly, first + 1_000), first + 7 * DAY);
		assert.equal(nextTime(weekly, first + 20 * DAY), first + 21 * DAY);
		assert.equal(nextTime({ ...weekly, every: null }, first), undefined);
	});

	it("comes back at the first of its times still to come, for any interval, clock and delay", async () => {
		const every = fc.constantFrom("PT1H", "PT6H", "P1D", "P1DT12H", "P1W", "P1M", "P3M", "P1Y");
		const first = fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2030, 0, 1) });
		const offset = fc.integer({ min: -48, max: 56 }).map((quarters) => quarters * 15);
		await fc.assert(
			fc.property(every, first, offset, fc.nat(50), fc.integer({ min: -HOUR, max: 400 * DAY }), (every, first, offset, done, late) => {
				const nth = (n: number) => (n === 0 ? first : addDuration(first, parseDuration(every)!, n, offset));
				const at = nth(done);
				const now = at + late;
				const next = nextTime({ id: 1, at, text: "", task: 1, every, first_at: first, utc_offset: offset }, now)!;
				let n = done + 1;
				while (nth(n) <= now) n++;
				assert.equal(next, nth(n));
			}),
		);
	});
});
