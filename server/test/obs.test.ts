// What the bot measures about itself, over a core on the faux provider, and the text of `bot stats`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ChatLog, DEFAULT_CHAT } from "../src/chatlog.ts";
import { Core } from "../src/core.ts";
import { openDb } from "../src/db.ts";
import { planLimits } from "../src/models.ts";
import { quantile, stats } from "../src/stats.ts";

const TZ = "America/Sao_Paulo";
let dir: string;
before(async () => {
	dir = await mkdtemp(join(tmpdir(), "bot-obs-"));
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});

async function rig(name: string, options: { viewCapBytes?: number; compactor?: boolean; keepRecentTokens?: number } = {}) {
	const path = join(dir, `${name}.sqlite`);
	const db = await openDb(path);
	const chatlog = new ChatLog(db);
	await chatlog.addPerson("ana");
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 500_000 }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
	const reports: string[] = [];
	const core = await Core.open({
		db,
		chatlog,
		models,
		model,
		compactorModel: options.compactor ? model : undefined,
		botName: "Zé",
		timeZone: TZ,
		viewCapBytes: options.viewCapBytes,
		// Without it, the production settings apply: the 360K trigger of a 500K window.
		compaction:
			options.keepRecentTokens === undefined
				? undefined
				: { modelOverrides: { [`${model.provider}/${model.modelId}`]: { keepRecentTokens: options.keepRecentTokens } } },
		report: (message) => reports.push(message),
	});
	let n = 0;
	const say = async (text: string) => {
		const { message } = await chatlog.append({
			id: `${name}-${++n}`,
			chat: DEFAULT_CHAT,
			entry_id: null,
			author: "ana",
			text,
			ts: Date.now(),
		});
		await core.receive(message);
		await core.harness.waitForIdle(BG);
	};
	return { db, path, core, faux, say, reports };
}

const until = async (check: () => Promise<boolean>) => {
	for (let i = 0; i < 250; i++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("timed out");
};

describe("observability", () => {
	it("records requests, tools, answers and failures, without their text", async () => {
		const r = await rig("basic");
		const failure: FauxResponseStep = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 bad request" });
		r.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("lembretes", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Nenhum segredo."),
		]);
		await r.say("segredo: quais lembretes?");
		r.faux.setResponses([failure, failure, failure, failure]);
		await r.say("e agora?");
		await until(async () => (await r.db.all("SELECT 1 FROM obs_answers")).length === 2);

		const requests = await r.db.all<{
			chat: string;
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
			requests.slice(0, 2).map((q) => [q.chat, q.purpose, q.stop, q.tools]),
			[
				["geral", "answer", "toolUse", 1],
				["geral", "answer", "stop", 0],
			],
		);
		// The faux provider counts a first prompt as written to the cache.
		assert.ok(requests[0].input + requests[0].cache_read + requests[0].cache_write > 0);
		assert.equal(requests[0].thinking, "medium");
		assert.equal(requests[2].stop, "error");
		assert.match(requests[2].error!, /400/);
		assert.deepEqual(
			(await r.db.all<{ name: string; failed: number }>("SELECT name, failed FROM obs_tools")).map((t) => ({ ...t })),
			[{ name: "lembretes", failed: 0 }],
		);
		const answers = await r.db.all<{ outcome: string; wait_ms: number }>("SELECT outcome, wait_ms FROM obs_answers ORDER BY id");
		assert.deepEqual(
			answers.map((a) => a.outcome),
			["done", "model_error"],
		);
		assert.ok(answers.every((a) => a.wait_ms >= 0 && a.wait_ms < 60_000));

		for (const table of ["obs_requests", "obs_tools", "obs_answers", "obs_events", "obs_compactions"]) {
			assert.doesNotMatch(JSON.stringify(await r.db.all(`SELECT * FROM ${table}`)), /segredo/, table);
		}
		const text = await stats(r.db, 7, TZ);
		assert.match(text, /1 de 2; espera/);
		assert.match(text, /faux-1 \(medium\) · respostas/);
		assert.match(text, /lembretes\s+1\s+0/);
		assert.match(text, /Partidas do serviço: 1/);
		await r.core.close();
	});

	it("records a compaction: lines, merges, the compactor's requests and its failures", async () => {
		const r = await rig("compaction", { viewCapBytes: 900, compactor: true, keepRecentTokens: 1 });
		const long = "muito ".repeat(200);
		r.faux.setResponses(Array.from({ length: 4 }, (_, i) => fauxAssistantMessage(`resposta ${i} ${"x".repeat(200)}`)));
		for (let i = 0; i < 4; i++) await r.say(i === 0 ? long : `mensagem ${i}`);
		// The compactor: garbage for the long line, then a good summary, then errors.
		r.faux.setResponses([
			fauxAssistantMessage("isto não é JSON"),
			fauxAssistantMessage("ana: resumo"),
			...Array.from({ length: 10 }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "500" })),
		]);
		const conversation = await r.core.conversationFor();
		await r.core.harness.waitForTask(await conversation.compact(undefined, BG), BG);
		await r.core.harness.waitForIdle(BG);

		const rows = await r.db.all<Record<string, number | string>>("SELECT * FROM obs_compactions");
		assert.equal(rows.length, 1);
		const c = rows[0];
		assert.equal(c.chat, "geral");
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
		assert.equal(asked[0].purpose, "lines");
		assert.equal(asked.filter((a) => a.purpose === "merge").length, c.merges);
		// Cut: the garbage line and every merge after the good one.
		assert.equal(c.fallbacks, 1 + (c.merges as number) - 1);
		assert.ok(r.reports.some((m) => /not JSON/.test(m)));
		assert.doesNotMatch(JSON.stringify(await r.db.all("SELECT * FROM obs_events")), /isto não/);
		assert.match(await stats(r.db, 7, TZ), /1; 0 seguraram uma resposta; 0 falharam; \d+ textos cortados/);
		await r.core.close();
	});

	it("marks a compaction an answer had to wait for", async () => {
		const r = await rig("blocking");
		// A context over the 360K trigger: the next request has to compact first.
		r.faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("grande ".repeat(220_000)), fauxAssistantMessage("depois")]);
		await r.say("um");
		await r.say("dois");
		await r.say("três");
		const rows = await r.db.all<{ reason: string; blocking: number }>("SELECT reason, blocking FROM obs_compactions");
		assert.ok(
			rows.some((c) => c.reason === "threshold" && c.blocking === 1),
			JSON.stringify(rows),
		);
		await r.core.close();
	});

	it("shows nothing but zeros on an empty database", async () => {
		const db = await openDb(join(dir, "empty.sqlite"));
		assert.match(await stats(db, 7, TZ), /Mensagens respondidas\n {2}nenhuma/);
		await db.close();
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
});
