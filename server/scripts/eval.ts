// Fixed cases for the real model, each with an automatic check, run a few times: answers vary, and one good run says
// little. See deploy/eval.sh. A prompt change that lowers the score does not go to production.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { BOT, ChatLog } from "../src/chatlog.ts";
import { loadConfig } from "../src/config.ts";
import { Core } from "../src/core.ts";
import { openDb } from "../src/db.ts";
import { subscriptionModels } from "../src/models.ts";
import { formatTime } from "../src/time.ts";

type Case = {
	name: string;
	at: string;
	clock: number;
	/** The group's instructions. */
	instructions?: string;
	says: string[];
	/** What must be true at the end: the reminder's time, the notes (all in one text, "" for none), the last answer. */
	reminder?: string;
	notes?: RegExp;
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
		name: "guarda uma nota quando pedem",
		...DAY,
		says: ["bot, sou alérgica a camarão. quero que você lembre disso sempre"],
		notes: /^[^\n]*ana[^\n]*camarão[^\n]*$/i,
	},
	{ name: "não guarda nota sem pedirem", ...DAY, says: ["hoje almocei camarão com o meu irmão, estava ótimo"], notes: /^$/ },
	{
		name: "segue uma nota",
		...DAY,
		says: ["quero que você sempre me chame de Nina, não esquece", "oi! me dá um bom dia"],
		notes: /nina/i,
		answer: /nina/i,
	},
	{
		name: "esquece uma nota",
		...DAY,
		says: ["lembra sempre que eu não tomo café", "voltei a tomar café, pode esquecer aquilo"],
		notes: /^$/,
	},
];

const runs = Number(process.argv[2] ?? 3);
const config = loadConfig();
const models = subscriptionModels(config.credentialsPath);

async function attempt(c: Case): Promise<string | undefined> {
	const dir = await mkdtemp(join(tmpdir(), "bot-eval-"));
	const start = Date.parse(c.at);
	const began = Date.now();
	const now = () => start + Date.now() - began;
	const db = await openDb(join(dir, "bot.sqlite"));
	const chatlog = new ChatLog(db);
	await chatlog.addPerson("ana");
	const { model, compactorModel, thinkingLevel } = config;
	const core = await Core.open({ db, chatlog, models, model, compactorModel, thinkingLevel, now });
	try {
		if (c.instructions !== undefined) await core.guidance.setInstructions({ text: c.instructions, person: "ana", ts: now() });
		for (const [i, text] of c.says.entries()) {
			const { message } = await chatlog.append({
				id: `m${i}`,
				author: "ana",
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
		const notes = (await core.guidance.notes()).map((n) => n.text).join("\n");
		if (c.notes !== undefined && !c.notes.test(notes)) return `notas: ${JSON.stringify(notes)}; disse: ${last?.text}`;
		if (c.answer !== undefined && !c.answer.test(last?.text ?? "")) return `disse: ${last?.text}`;
		return undefined;
	} finally {
		await core.close();
		await rm(dir, { recursive: true, force: true });
	}
}

let passed = 0;
for (const c of CASES) {
	const results = await Promise.all(Array.from({ length: runs }, () => attempt(c).catch((error) => String(error))));
	const wrong = results.filter((r) => r !== undefined);
	passed += runs - wrong.length;
	console.log(`${runs - wrong.length}/${runs}  ${c.name}${wrong.map((w) => `\n       ${w}`).join("")}`);
}
console.log(`${passed} de ${CASES.length * runs}, com ${config.model.modelId}`);
process.exitCode = passed === CASES.length * runs ? 0 : 1;
