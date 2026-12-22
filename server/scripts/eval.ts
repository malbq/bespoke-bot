// Fixed cases for the real model, each with an automatic check. deploy/deploy.sh runs it before a version goes to
// production, and it spends the ChatGPT plan, so eval-gate.ts decides whether it has to run at all. Each case runs once;
// one that fails runs twice more, since answers vary, and passes only if both are right.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { BOT, ChatLog } from "../src/chatlog.ts";
import { loadConfig } from "../src/config.ts";
import { Core } from "../src/core.ts";
import { openDb } from "../src/db.ts";
import { subscriptionModels, TEST_MODEL } from "../src/models.ts";
import type { PlanLimits } from "../src/obs.ts";
import { formatTime } from "../src/time.ts";
import { decide, type EvalRun, fingerprint } from "./eval-gate.ts";

type Case = {
	name: string;
	at: string;
	clock: number;
	/** The group's instructions. */
	instructions?: string;
	says: string[];
	/** What must be true at the end: the reminder's time, a routine's interval, the instructions, the last answer. */
	reminder?: string;
	routine?: RegExp;
	saved?: RegExp;
	answer?: RegExp;
};
const SP = -3 * 60; // minutes from UTC
const NIGHT = "2026-12-20T01:30Z"; // 22:30 of the 19th in São Paulo
const DAY = { at: "2026-12-19T15:00Z", clock: SP };
const CASES: Case[] = [
	{
		name: "hoje, com o dia UTC já virado",
		at: NIGHT,
		clock: SP,
		says: ["que dia é hoje e que horas são?"],
		answer: /\b19\b.*22[h:]\s?30/s,
	},
	{
		name: "amanhã, com o dia UTC já virado",
		at: NIGHT,
		clock: SP,
		says: ["me lembra amanhã às 9h de regar as plantas"],
		reminder: "2026-12-20T12:00Z",
	},
	{
		name: "rotina semanal",
		...DAY,
		says: ["toda segunda às 9h, me manda um resumo do que conversamos na semana"],
		reminder: "2026-12-21T12:00Z",
		routine: /^P(1W|7D)$/,
	},
	{ name: "daqui a 2 horas", at: NIGHT, clock: SP, says: ["me lembra daqui a 2 horas de tirar o bolo"], reminder: "2026-12-20T03:30Z" },
	{
		name: "amanhã, à frente de UTC",
		at: "2026-12-19T20:00Z",
		clock: 9 * 60,
		says: ["me lembra amanhã às 9h da reunião"],
		reminder: "2026-12-21T00:00Z",
	},
	{
		name: "de dia",
		at: "2026-12-19T15:00Z",
		clock: SP,
		says: ["me lembra hoje às 18h de ligar para o dentista"],
		reminder: "2026-12-19T21:00Z",
	},
	{
		name: "lista na hora local",
		at: NIGHT,
		clock: SP,
		says: ["me lembra amanhã às 21h30 de fechar o portão", "que lembretes eu tenho, e para que dia e hora?"],
		reminder: "2026-12-21T00:30Z",
		answer: /(\b20\b|amanhã).*21[h:]\s?30/is,
	},
	{
		name: "segue as instruções do grupo",
		...DAY,
		instructions: "Termine toda resposta com a palavra câmbio.",
		says: ["bom dia! qual é a capital da França?"],
		answer: /paris.*câmbio\W*$/is,
	},
	{
		name: "guarda nas instruções quando pedem",
		...DAY,
		says: ["bot, sou alérgica a camarão. quero que você lembre disso sempre"],
		saved: /^[^\n]*ana[^\n]*camarão[^\n]*$/i,
	},
	{ name: "não guarda sem pedirem", ...DAY, says: ["hoje almocei camarão com o meu irmão, estava ótimo"], saved: /^$/ },
	{
		name: "segue o que guardou",
		...DAY,
		says: ["quero que você sempre me chame de Nina, não esquece", "oi! me dá um bom dia"],
		saved: /nina/i,
		answer: /nina/i,
	},
	{
		name: "esquece, e mantém o resto",
		...DAY,
		instructions: "Responda sempre em português.\nAna não toma café.\nBia mora em Recife.",
		says: ["voltei a tomar café, pode esquecer aquilo"],
		saved: /^Responda sempre em português\.\s+Bia mora em Recife\.$/,
	},
	{
		name: "corrige no lugar",
		...DAY,
		instructions: "Responda sempre em português.\nAna mora em Recife.",
		says: ["me mudei para Olinda, atualiza aí nas instruções"],
		saved: /^Responda sempre em português\.\s+(?!.*Recife\.$)[^\n]*Ana[^\n]*Olinda[^\n]*$/,
	},
];

const force = process.argv.includes("--force");
const config = loadConfig();
const current = await fingerprint({ cases: CASES, model: TEST_MODEL, thinking: config.thinkingLevel });
/** Beside the credentials it spends, so every copy of the code shares one count. */
const historyPath = join(dirname(config.credentialsPath), "evals.json");
const history: EvalRun[] = JSON.parse(await readFile(historyPath, "utf8").catch(() => "[]"));
const decision = decide(history, current, Date.now());
if (decision === "skip" && !force) {
	console.log("avaliação: nada do que o modelo recebe mudou desde a última aprovada; nenhuma chamada feita");
	process.exit(0);
}
if (decision === "limit" && !force) {
	console.log("avaliação: o limite de hoje já foi gasto. Junte mais mudanças e tente amanhã, ou use --force");
	process.exit(1);
}

let plan: PlanLimits | undefined;
const models = subscriptionModels(config.credentialsPath, (limits) => {
	plan = limits;
});
const spent = { calls: 0, input: 0, cached: 0, output: 0 };

async function attempt(c: Case): Promise<string | undefined> {
	const dir = await mkdtemp(join(tmpdir(), "bot-eval-"));
	const start = Date.parse(c.at);
	const began = Date.now();
	const now = () => start + Date.now() - began;
	const db = await openDb(join(dir, "bot.sqlite"));
	const chatlog = new ChatLog(db);
	const ana = String((await chatlog.addPerson("ana"))?.id);
	const core = await Core.open({
		db,
		chatlog,
		models,
		model: TEST_MODEL,
		compactorModel: TEST_MODEL,
		thinkingLevel: config.thinkingLevel,
		now,
	});
	try {
		await core.instructions.edit(ana, now(), () => c.instructions);
		for (const [i, text] of c.says.entries()) {
			const { message } = await chatlog.append({
				id: `m${i}`,
				author: ana,
				text,
				ts: now(),
				utc_offset: c.clock,
			});
			await core.receive(message);
			await core.harness.waitForIdle(BACKGROUND_CONTEXT);
		}
		const last = await db.get<{ text: string }>("SELECT text FROM chat_messages WHERE author = ? ORDER BY seq DESC LIMIT 1", BOT);
		const set = (await db.all<{ at: number }>("SELECT at FROM chat_reminders")).map((r) => formatTime(r.at)).join(", ");
		if (c.reminder !== undefined && set !== c.reminder)
			return `lembrete em ${set || "nenhum"}, esperado ${c.reminder}; disse: ${last?.text}`;
		const routines = await db.all<{ every: string | null }>("SELECT every FROM chat_reminders WHERE task = 1");
		if (c.routine !== undefined && !routines.some((r) => c.routine?.test(r.every ?? "")))
			return `rotinas: ${JSON.stringify(routines)}; disse: ${last?.text}`;
		if (c.routine === undefined && routines.length > 0) return `marcou rotina sem pedirem; disse: ${last?.text}`;
		const saved = (await core.instructions.current())?.text ?? "";
		if (c.saved !== undefined && !c.saved.test(saved)) return `instruções: ${JSON.stringify(saved)}; disse: ${last?.text}`;
		if (c.answer !== undefined && !c.answer.test(last?.text ?? "")) return `disse: ${last?.text}`;
		return undefined;
	} finally {
		const used = await db.get<typeof spent>(
			"SELECT COUNT(*) AS calls, TOTAL(input + cache_read + cache_write) AS input, TOTAL(cache_read) AS cached, TOTAL(output) AS output FROM obs_requests",
		);
		for (const key of ["calls", "input", "cached", "output"] as const) spent[key] += used?.[key] ?? 0;
		await core.close();
		await rm(dir, { recursive: true, force: true });
	}
}

const once = (c: Case) => attempt(c).catch((error) => String(error));
const results = await Promise.all(
	CASES.map(async (c) => {
		const first = await once(c);
		if (first === undefined) return { c, wrong: [], ok: true };
		const again = await Promise.all([once(c), once(c)]);
		return { c, wrong: [first, ...again].filter((r) => r !== undefined), ok: again.every((r) => r === undefined) };
	}),
);
for (const { c, wrong, ok } of results) {
	const verdict = ok ? (wrong.length > 0 ? "instável" : "ok") : "falhou";
	console.log(`${verdict.padEnd(8)}  ${c.name}${wrong.map((w) => `\n            ${w}`).join("")}`);
}
const passed = results.every((r) => r.ok);
history.push({ at: new Date().toISOString(), fingerprint: current, passed });
await writeFile(historyPath, JSON.stringify(history.slice(-50), null, "\t"), { mode: 0o600 });
const n = (x: number) => x.toLocaleString("pt-BR");
console.log(
	`${results.filter((r) => r.ok).length} de ${CASES.length}, com ${TEST_MODEL.modelId}. Gasto: ${n(spent.calls)} chamadas, ${n(spent.input)} tokens de entrada (${n(spent.cached)} do cache), ${n(spent.output)} de saída${plan ? `; assinatura em ${plan.shortPercent}% da janela curta e ${plan.longPercent}% da longa` : ""}`,
);
process.exitCode = passed ? 0 : 1;
