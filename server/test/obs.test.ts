// What the bot measures about itself, over a core on the faux provider, and the text of `bot stats`.
import assert from "node:assert/strict";
import { it } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openDb } from "../src/db.ts";
import { planLimits } from "../src/models.ts";
import { Obs } from "../src/obs.ts";
import { quantile, stats } from "../src/stats.ts";
import { atEnd, reports, rig, until } from "./rig.ts";

const failure = (errorMessage: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage });

it("records requests, tools, answers and failures, without their text", async (t) => {
	const r = await rig(t);
	r.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("reminder_list", {})], { stopReason: "toolUse" }),
		fauxAssistantMessage("Nenhum segredo."),
	]);
	await r.ask("ana", "segredo: quais lembretes?");
	r.faux.setResponses(Array.from({ length: 4 }, () => failure("400 bad request")));
	await r.say("ana", "e agora?");
	await until(async () => (await r.db.all("SELECT 1 FROM obs_answers")).length === 2);
	const reported = r.errors.take();
	assert.match(reported.join(), /model_error/);
	assert.deepEqual(
		(await r.db.all<{ detail: string }>("SELECT detail FROM obs_events WHERE kind = 'error' ORDER BY id")).map((e) => e.detail),
		reported,
	);

	const requests = await r.db.all<{
		purpose: string;
		stop: string;
		tools: number;
		input: number;
		cache_read: number;
		cache_write: number;
		thinking: string;
		error: string | null;
	}>("SELECT * FROM obs_requests ORDER BY id");
	assert.deepEqual(
		requests.slice(0, 2).map((q) => [q.purpose, q.stop, q.tools]),
		[
			["answer", "toolUse", 1],
			["answer", "stop", 0],
		],
	);
	// The faux provider counts a first prompt as written to the cache.
	const [first, , failed] = requests;
	assert.ok(first && failed);
	assert.ok(first.input + first.cache_read + first.cache_write > 0);
	assert.equal(first.thinking, "medium");
	assert.equal(failed.stop, "error");
	assert.match(failed.error ?? "", /400/);
	const [used, ...others] = await r.db.all<{ name: string; failed: number; duration_ms: number }>("SELECT * FROM obs_tools");
	assert.deepEqual([used?.name, used?.failed, others.length], ["reminder_list", 0, 0]);
	// Null would pass for a number: in a comparison it is zero.
	assert.equal(typeof used?.duration_ms, "number");
	assert.ok(used && used.duration_ms >= 0 && used.duration_ms < 60_000);
	const answers = await r.db.all<{ outcome: string; wait_ms: number }>("SELECT outcome, wait_ms FROM obs_answers ORDER BY id");
	assert.deepEqual(
		answers.map((a) => a.outcome),
		["done", "model_error"],
	);
	assert.ok(answers.every((a) => a.wait_ms >= 0 && a.wait_ms < 60_000));

	for (const table of ["obs_requests", "obs_tools", "obs_answers", "obs_events", "obs_compactions"]) {
		assert.doesNotMatch(JSON.stringify(await r.db.all(`SELECT * FROM ${table}`)), /segredo/, table);
	}
	const text = await stats(r.db, 7);
	assert.match(text, /1 de 2; espera/);
	assert.match(text, /faux-1 \(medium\) · respostas/);
	assert.match(text, /reminder_list\s+1\s+0/);
	assert.match(text, / 0 de 8\.000 caracteres/);
	assert.match(text, /Partidas do serviço: 1/);
});

it("records a compaction: lines, merges, the compactor's requests and its failures", async (t) => {
	const r = await rig(t, { viewCapBytes: 900, compactor: true, keepRecentTokens: 1 });
	r.faux.setResponses(Array.from({ length: 4 }, (_, i) => fauxAssistantMessage(`resposta ${i} ${"x".repeat(200)}`)));
	for (let i = 0; i < 4; i++) await r.ask("ana", i === 0 ? "muito ".repeat(200) : `mensagem ${i}`);
	// The compactor: garbage for the long line, then a good summary, then errors.
	r.faux.setResponses([
		fauxAssistantMessage("isto não é JSON"),
		fauxAssistantMessage("ana: resumo"),
		...Array.from({ length: 10 }, () => failure("500")),
	]);
	await r.compact();

	const rows = await r.db.all<Record<string, number | string>>("SELECT * FROM obs_compactions");
	assert.equal(rows.length, 1);
	const [c] = rows;
	assert.ok(c);
	assert.equal(c.reason, "manual");
	assert.equal(c.outcome, "summary");
	assert.equal(c.condensed, 1);
	assert.ok((c.lines as number) >= 6);
	assert.ok((c.merges as number) >= 2);
	assert.ok((c.context_tokens as number) > 0);
	assert.equal(c.view_bytes_before, 0);
	assert.ok((c.view_bytes_after as number) > 0);
	const asked = await r.db.all<{ purpose: string; stop: string }>(
		"SELECT purpose, stop FROM obs_requests WHERE purpose != 'answer' ORDER BY id",
	);
	assert.equal(asked[0]?.purpose, "lines");
	assert.equal(asked.filter((a) => a.purpose === "merge").length, c.merges);
	// Cut: the garbage line and every merge after the good one.
	assert.equal(c.fallbacks, 1 + (c.merges as number) - 1);
	const [garbage, ...others] = r.errors.take();
	assert.equal(garbage, "compactor: lines answer was not JSON");
	assert.deepEqual(new Set(others), new Set(["compactor: error 500"]));
	assert.doesNotMatch(JSON.stringify(await r.db.all("SELECT * FROM obs_events")), /isto não/);
	assert.match(await stats(r.db, 7), /1; 0 seguraram uma resposta; 0 falharam; \d+ textos cortados/);
});

it("marks a compaction an answer had to wait for", async (t) => {
	const r = await rig(t);
	// A context over the 130K limit: the next request has to compact first.
	r.faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("grande ".repeat(90_000)), fauxAssistantMessage("depois")]);
	for (const text of ["um", "dois", "três"]) await r.ask("ana", text);
	const rows = await r.db.all<{ reason: string; blocking: number }>("SELECT reason, blocking FROM obs_compactions");
	assert.ok(
		rows.some((c) => c.reason === "threshold" && c.blocking === 1),
		JSON.stringify(rows),
	);
});

it("shows nothing but zeros on an empty database", async () => {
	const db = await openDb(":memory:");
	assert.match(await stats(db, 7), /Mensagens respondidas\n {2}nenhuma/);
	await db.close();
});

it("tells the last days only: waits, costs, cache, compactions, notifications and the plan", async (t) => {
	const db = await openDb(":memory:");
	atEnd(t, () => db.close());
	const now = Date.UTC(2026, 11, 20, 12);
	const HOUR = 3_600_000;
	const old = now - 24 * HOUR - 1;
	const insert = async (table: string, rows: Record<string, unknown>[]) => {
		for (const row of rows) {
			const keys = Object.keys(row);
			await db.run(`INSERT INTO ${table} (${keys}) VALUES (${keys.map(() => "?")})`, ...(Object.values(row) as string[]));
		}
	};
	await insert("obs_answers", [
		{ ts: old, message: "m0", wait_ms: 99_000, outcome: "done" },
		...[1_500, 2_000, 60_000].map((wait_ms, i) => ({ ts: now, message: `m${i}`, wait_ms, outcome: "done" })),
		{ ts: now, message: "m9", wait_ms: 5, outcome: "model_error" },
	]);
	const request = { ts: now, model: "astra", thinking: "medium", input: 1_000, output: 50, cost: 0.25, stop: "stop", tools: 0 };
	await insert("obs_requests", [
		{ ...request, ts: old, purpose: "answer", cache_read: 0, cache_write: 0, duration_ms: 1 },
		{ ...request, purpose: "answer", cache_read: 2_500, cache_write: 500, duration_ms: 1_000 },
		{ ...request, purpose: "answer", cache_read: 0, cache_write: 0, duration_ms: 3_000, stop: "error" },
		{ ...request, purpose: "merge", cache_read: 0, cache_write: 0, duration_ms: null },
	]);
	await insert("obs_compactions", [
		{
			...{ ts: now - HOUR, reason: "threshold", blocking: 1, outcome: "summary", duration_ms: 2_000, context_tokens: 120_000 },
			...{ entries: 9, lines: 8, condensed: 2, merges: 3, fallbacks: 1 },
			...{ view_bytes_before: 0, view_bytes_after: 30_720, view_cap_bytes: 120_000 },
		},
	]);
	await insert("obs_tools", [
		{ ts: old, name: "banco", failed: 1, duration_ms: 90_000 },
		{ ts: now, name: "lista", failed: 0, duration_ms: null },
		...[1_000, 2_000, 9_000].map((duration_ms) => ({ ts: now, name: "banco", failed: duration_ms > 5_000 ? 1 : 0, duration_ms })),
	]);
	await insert("obs_events", [
		{ ts: now, kind: "push", detail: "sent" },
		{ ts: now, kind: "push", detail: "sent" },
		{ ts: now, kind: "push", detail: "failed" },
		{ ts: old, kind: "error", detail: "velho" },
		{ ts: now, kind: "error", detail: "novo" },
	]);
	await insert("obs_limits", [
		{
			...{ ts: now, plan: "plus", short_percent: 12, short_minutes: 300, short_reset_at: now - 1 },
			...{ long_percent: 34, long_minutes: 10_080, long_reset_at: now + HOUR },
		},
	]);
	const text = await stats(db, 1, now);
	const row = (start: string) =>
		text
			.split("\n")
			.find((line) => line.trim().startsWith(start))
			?.trim()
			.split(/ {2,}/);
	assert.match(text, /3 de 4; espera: metade até 2 s, 95% até 60 s/);
	assert.deepEqual(row("astra (medium)"), ["astra (medium) · respostas", "2", "1", "5.000", "50%", "100", "0.5000", "1 s", "3 s"]);
	assert.deepEqual(row("astra · fusões"), ["astra · fusões", "1", "0", "1.000", "0%", "50", "0.2500", "-", "-"]);
	assert.match(text, /1; 1 seguraram uma resposta; 0 falharam; 1 textos cortados/);
	// After it, the context of the first good answer since.
	assert.deepEqual(row("2026-12-20T11:00Z"), [
		...["2026-12-20T11:00Z", "tamanho (segurou)", "2 s", "120.000", "4.000"],
		...["8", "2", "3", "30 KiB", "26%"],
	]);
	assert.deepEqual(row("banco"), ["banco", "3", "1", "2 s", "9 s"]);
	assert.deepEqual(row("lista"), ["lista", "1", "0", "-", "-"]);
	assert.match(text, /2 entregues ao Google; 1 falharam/);
	assert.match(text, /Uso da assinatura \(plus\)/);
	assert.match(text, /janela de 5 h: renovada desde a última medida\n {2}janela de 7 dias: 34% \(renova 2026-12-20T13:00Z\)/);
	assert.match(text, /Erros: 1\n {2}2026-12-20T12:00Z {2}novo/);
	assert.doesNotMatch(text, /velho/);
});

it("never breaks an answer: a measure that fails is reported, and none is written while closing", async (t) => {
	const db = await openDb(":memory:");
	const errors = reports(t);
	const obs = new Obs(db, errors.report);
	await db.exec("DROP TABLE obs_tools");
	await obs.tool(1, "read", false, 1);
	assert.deepEqual(errors.take(), ["obs: obs_tools no such table: obs_tools"]);
	obs.close();
	await db.close();
	await obs.tool(1, "read", false, 1);
});

it("reads the plan's use from the headers, or nothing", () => {
	const headers = {
		"x-codex-plan-type": "plus",
		"x-codex-primary-used-percent": "0",
		"x-codex-primary-window-minutes": "300",
		"x-codex-primary-reset-at": "1797728490",
		"x-codex-secondary-used-percent": "9",
		"x-codex-secondary-window-minutes": "10080",
		"x-codex-secondary-reset-at": "1797853604",
	};
	assert.deepEqual(planLimits(headers), {
		plan: "plus",
		shortPercent: 0,
		shortMinutes: 300,
		shortResetAt: 1797728490000,
		longPercent: 9,
		longMinutes: 10080,
		longResetAt: 1797853604000,
	});
	assert.equal(planLimits({ "content-type": "text/event-stream" }), undefined);
	assert.equal(quantile([3, 1, 2], 0.5), 2);
	assert.equal(quantile([], 0.5), undefined);
});
