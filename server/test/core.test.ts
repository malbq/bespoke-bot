// End to end through pi-durable with pi-ai's faux provider: no network, no account.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	type FauxProviderHandle,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { BOT, ChatLog, type ChatMessage } from "../src/chatlog.ts";
import { Core, contextSizes } from "../src/core.ts";
import { type Db, openDb } from "../src/db.ts";
import { applyEdit, INSTRUCTIONS_CHARS } from "../src/instructions.ts";
import type { PluggyAccess } from "../src/pluggy.ts";
import { nextTime } from "../src/reminders.ts";
import { parseInstant } from "../src/time.ts";

type Rig = { db: Db; chatlog: ChatLog; core: Core; faux: FauxProviderHandle; seen: ChatMessage[]; path: string };

let dir: string;
before(async () => {
	dir = await mkdtemp(join(tmpdir(), "bot-core-"));
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});

let n = 0;
type RigOptions = {
	path?: string;
	faux?: FauxProviderHandle;
	keepRecentTokens?: number;
	idleMs?: number;
	files?: string;
	pluggy?: PluggyAccess;
};
async function rig(options: RigOptions = {}): Promise<Rig> {
	const path = options.path ?? join(dir, `t${++n}.sqlite`);
	const db = await openDb(path);
	const chatlog = new ChatLog(db);
	const faux = options.faux ?? fauxProvider({ models: [{ id: "faux-1", contextWindow: 500_000 }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const core = await Core.open({
		db,
		chatlog,
		models,
		model: { provider: model.provider, modelId: model.id },
		files: options.files,
		pluggy: options.pluggy,
		idleMs: options.idleMs,
		compaction:
			options.keepRecentTokens === undefined
				? undefined
				: { modelOverrides: { [`${model.provider}/${model.id}`]: { keepRecentTokens: options.keepRecentTokens } } },
		report: (message, error) => {
			if (!/listener/.test(message)) console.error("[report]", message, error ?? "");
		},
	});
	const seen: ChatMessage[] = [];
	core.onMessage((m) => seen.push(m));
	return { db, chatlog, core, faux, seen, path };
}

let ids = 0;
/** A message of the person with this name, in the log. */
async function say(r: Rig, name: string, text: string, ts = Date.now()) {
	const author = String((await r.chatlog.person(name))?.id);
	return (await r.chatlog.append({ id: `m${++ids}`, author, text, ts })).message;
}

async function until<T>(check: () => Promise<T | undefined> | T | undefined, ms = 5_000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

const botMessages = (r: Rig) => r.db.all<ChatMessage>("SELECT * FROM chat_messages WHERE author = ? ORDER BY seq", BOT);
/** The bot's messages once there is one: the first is always there. */
const firstBotMessages = (r: Rig) =>
	until(async (): Promise<[ChatMessage, ...ChatMessage[]] | undefined> => {
		const [first, ...rest] = await botMessages(r);
		return first === undefined ? undefined : [first, ...rest];
	});

const textOf = (content: unknown) =>
	typeof content === "string" ? content : (content as { text?: string }[]).map((b) => b.text ?? "").join("");

/** A response that records the context the model got. */
function recording(into: string[][], answer: string): FauxResponseStep {
	return (context) => {
		into.push(context.messages.map((m) => textOf(m.content)));
		return fauxAssistantMessage(answer);
	};
}

describe("context sizes", () => {
	it("are three equal parts, also in a small window", () => {
		assert.deepEqual(contextSizes(272_000), { limit: 130_000, start: 120_000, keepRecent: 40_000, viewCapBytes: 120_000 });
		assert.deepEqual(contextSizes(100_000), { limit: 80_000, start: 70_000, keepRecent: 23_333, viewCapBytes: 69_999 });
	});
});

describe("core", () => {
	it("answers a message and delivers it to the log once", async () => {
		const r = await rig();
		await r.chatlog.addPerson("ana");
		const contexts: string[][] = [];
		r.faux.setResponses([recording(contexts, "Oi, Ana!")]);

		const m = await say(r, "ana", "oi");
		await r.core.receive(m);
		await r.core.receive(m); // a retry with the same id submits nothing new

		const [answer] = await firstBotMessages(r);
		assert.equal(answer.text, "Oi, Ana!");
		assert.match(answer.id, /^bot:/);
		await r.core.harness.waitForIdle(BG);
		assert.equal(r.faux.state.callCount, 1);
		assert.equal((await botMessages(r)).length, 1);
		assert.deepEqual(
			r.seen.map((s) => s.text),
			["Oi, Ana!"],
		);
		assert.match(contexts[0]?.at(-1) ?? "", /^\[ana · \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z\] oi$/);
		assert.equal((await r.chatlog.pendingSubmissions()).length, 0);
		await r.core.close();
	});

	it("answers every person, and a message sent while it answers joins that answer", async () => {
		const r = await rig();
		await r.chatlog.addPerson("ana");
		await r.chatlog.addPerson("bia");
		const contexts: string[][] = [];
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		r.faux.setResponses([
			// The first request waits until Bia has written, so her message lands mid-run.
			async (context) => {
				contexts.push(context.messages.map((m) => textOf(m.content)));
				await held;
				return fauxAssistantMessage("Primeira.");
			},
			recording(contexts, "Sábado às 20h, Bia."),
		]);

		await r.core.receive(await say(r, "ana", "jantar sábado às 20h?"));
		await until(() => (contexts.length > 0 ? true : undefined));
		await r.core.receive(await say(r, "bia", "que horas é o jantar?"));
		release();

		await firstBotMessages(r);
		await r.core.harness.waitForIdle(BG);
		assert.equal(r.faux.state.callCount, 2);
		const second = (contexts[1] ?? []).join("\n");
		assert.match(second, /\[ana · .*\] jantar sábado às 20h\?/);
		assert.match(second, /\[bia · .*\] que horas é o jantar\?/);
		assert.deepEqual((await botMessages(r)).map((m) => m.text).at(-1), "Sábado às 20h, Bia.");
		await r.core.close();
	});

	it("hands over messages a crash left out of the core", async () => {
		const first = await rig();
		await first.chatlog.addPerson("ana");
		// In the log, never submitted: the process died between the two.
		await say(first, "ana", "ainda está aí?");
		await first.core.close();

		const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 500_000 }] });
		faux.setResponses([fauxAssistantMessage("Estou.")]);
		const second = await rig({ path: first.path, faux });
		await second.core.recover();
		assert.equal((await firstBotMessages(second))[0].text, "Estou.");
		await second.core.close();
	});

	it("finishes a run that a close cut off, after reopening", async () => {
		const first = await rig();
		await first.chatlog.addPerson("ana");
		let started!: () => void;
		const startedP = new Promise<void>((resolve) => (started = resolve));
		first.faux.setResponses([
			(_context, options) =>
				new Promise((resolve) => {
					started();
					options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("", { stopReason: "aborted" })));
				}),
		]);
		await first.core.receive(await say(first, "ana", "pergunta longa"));
		await startedP;
		await first.core.close();

		const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 500_000 }] });
		faux.setResponses([fauxAssistantMessage("Resposta depois da queda.")]);
		const second = await rig({ path: first.path, faux });
		assert.equal((await botMessages(second)).length, 0);
		await second.core.recover();
		assert.equal((await firstBotMessages(second))[0].text, "Resposta depois da queda.");
		await second.core.close();
	});

	it("sets a reminder that fires in the chat and is recorded in the transcript", async () => {
		const r = await rig();
		await r.core.recover();
		await r.chatlog.addPerson("ana");
		const local = new Date(Date.now() + 1_500).toISOString();
		r.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("reminder_create", { at: local, text: "Ana: tomar água" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Combinado.")),
		]);
		await r.core.receive(await say(r, "ana", "me lembra de tomar água daqui a pouco"));
		const reminder = await until(async () => {
			const rows = await r.db.all<ChatMessage>("SELECT * FROM chat_messages WHERE id LIKE 'lembrete:%'");
			return rows[0];
		});
		assert.equal(reminder.text, "⏰ Ana: tomar água");
		await until(async () => {
			const row = await r.db.get<{ status: string }>("SELECT status FROM chat_reminders");
			return row?.status === "sent" ? true : undefined;
		});
		const view = await r.core.conversation.context(BG);
		assert.ok(view.messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("lembrete enviado por você")));
		await r.core.close();
	});

	it("runs a routine: at its time the bot does what it says and answers in the chat, and it comes back", async () => {
		const r = await rig();
		await r.core.recover();
		await r.chatlog.addPerson("ana");
		// In a second and a half, written on a São Paulo clock.
		const at = new Date(Date.now() + 1_500 - 3 * 3_600_000).toISOString().replace("Z", "-03:00");
		const asked: string[] = [];
		r.faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("reminder_create", { at, text: "Mandar à Ana o resumo da semana", task: true, every: "PT1H" }),
					fauxToolCall("reminder_create", { at, text: "rápido demais", task: true, every: "PT30M" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(fauxText("Combinado.")),
			(context) => {
				asked.push(textOf(context.messages.at(-1)?.content));
				return fauxAssistantMessage(fauxText("Ana, o resumo da semana: tudo certo."));
			},
		]);
		await r.core.receive(await say(r, "ana", "toda hora me manda o resumo"));
		const sent = await until(async () => (await botMessages(r)).find((m) => m.text.startsWith("Ana, o resumo")));
		assert.equal(sent.author, BOT);
		assert.match(asked[0] ?? "", /^\[Bot · .+-03:00\] \(rotina 1, marcada por você\) Mandar à Ana o resumo da semana$/);
		const row = await until(() =>
			r.db.get<{ at: number; status: string; n: number }>(
				"SELECT at, status, (SELECT COUNT(*) FROM chat_reminders) AS n FROM chat_reminders WHERE at > ?",
				parseInstant(at),
			),
		);
		assert.deepEqual({ ...row }, { at: parseInstant(at) + 3_600_000, status: "pending", n: 1 });
		assert.ok(!(await botMessages(r)).some((m) => m.text.includes("⏰")), "a routine sends no reminder text");
		await r.core.close();
	});

	it("puts a repeat after a long stop at its next time, without the ones it missed", () => {
		const day = Date.UTC(2027, 0, 4, 12);
		const weekly = { id: 1, at: day, text: "", task: 1 as const, every: "P1W", first_at: day, utc_offset: -180 };
		assert.equal(nextTime(weekly, day + 1_000), day + 7 * 86_400_000);
		assert.equal(nextTime(weekly, day + 20 * 86_400_000), day + 21 * 86_400_000);
		assert.equal(nextTime({ ...weekly, every: null }, day), undefined);
	});

	it("reaches Pluggy's API with a key the model never sees, only on Pluggy's host", async () => {
		const seen: string[] = [];
		let keys = 0;
		const server = createServer((req, res) => {
			if (req.url === "/auth") {
				let body = "";
				req.on("data", (c) => {
					body += c;
				});
				req.on("end", () => {
					const ok = JSON.parse(body).clientSecret === "segredo";
					res.writeHead(ok ? 200 : 401).end(JSON.stringify(ok ? { apiKey: `chave${++keys}` } : { message: "no" }));
				});
				return;
			}
			seen.push(`${req.method} ${req.url} ${req.headers["x-api-key"]}`);
			// The first key is dropped before its time: the tool asks for a new one.
			if (req.headers["x-api-key"] === "chave1") res.writeHead(401).end("{}");
			else res.writeHead(200).end(JSON.stringify({ results: [{ name: "Conta corrente", balance: 10 }] }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const r = await rig({ pluggy: { clientId: "id", clientSecret: "segredo", url } });
		await r.chatlog.addPerson("ana");
		const results: string[] = [];
		r.faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("pluggy_request", { method: "GET", path: "/accounts?itemId=1" }),
					fauxToolCall("pluggy_request", { method: "GET", path: "//outro.example/accounts" }),
					fauxToolCall("pluggy_request", { method: "POST", path: "/x", body: "{nada" }),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				for (const m of context.messages) if (m.role === "toolResult") results.push(textOf(m.content));
				return fauxAssistantMessage(fauxText("Você tem 10 reais."));
			},
		]);
		await r.core.receive(await say(r, "ana", "quanto tenho na conta?"));
		await until(async () => ((await botMessages(r)).some((m) => m.text === "Você tem 10 reais.") ? true : undefined));
		server.close();
		assert.deepEqual(seen, ["GET /accounts?itemId=1 chave1", "GET /accounts?itemId=1 chave2"]);
		assert.match(results[0] ?? "", /^HTTP 200\n.*Conta corrente/s);
		assert.match(results[1] ?? "", /só o caminho/);
		assert.match(results[2] ?? "", /JSON/);
		const prompt = JSON.stringify(await r.core.conversation.context(BG));
		assert.ok(!prompt.includes("segredo") && !prompt.includes("chave"), "the secret and the key stay out of the model's context");
		await r.core.close();
	});

	it("gives the model each message on its author's clock, and takes only instants", async () => {
		const r = await rig();
		await r.chatlog.addPerson("ana");
		let prompt = "";
		r.faux.setResponses([
			(context) => {
				prompt = JSON.stringify(context);
				return fauxAssistantMessage(fauxToolCall("reminder_create", { at: "2099-01-01T09:00", text: "sem fuso" }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage(fauxToolCall("reminder_create", { at: "2099-01-01T09:00-03:00", text: "com fuso" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Pronto."),
		]);
		const asked = { id: "relogio", author: String((await r.chatlog.person("ana"))?.id), text: "me lembra às 9h" };
		await r.core.receive((await r.chatlog.append({ ...asked, ts: Date.UTC(2026, 11, 20, 1, 30), utc_offset: -180 })).message);
		await until(async () => ((await botMessages(r)).some((m) => m.text === "Pronto.") ? true : undefined));
		assert.match(prompt, /\[ana · 2026-12-19T22:30-03:00\] me lembra/);
		const set = await r.db.all<{ text: string; at: number }>("SELECT text, at FROM chat_reminders");
		assert.deepEqual(
			set.map((x) => [x.text, x.at]),
			[["com fuso", Date.UTC(2099, 0, 1, 12)]],
		);
		await r.core.close();
	});

	it("keeps a reminder across a restart", async () => {
		const first = await rig();
		await first.chatlog.addPerson("ana");
		const local = new Date(Date.now() + 2_000).toISOString();
		first.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("reminder_create", { at: local, text: "reunião" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Marcado.")),
		]);
		await first.core.receive(await say(first, "ana", "me lembra da reunião"));
		await until(async () => ((await botMessages(first)).some((m) => m.text === "Marcado.") ? true : undefined));
		await first.core.close();

		const second = await rig({ path: first.path });
		await second.core.recover();
		const reminder = await until(async () => {
			const rows = await second.db.all<ChatMessage>("SELECT * FROM chat_messages WHERE id LIKE 'lembrete:%'");
			return rows[0];
		});
		assert.equal(reminder.text, "⏰ reunião");
		assert.ok(second.seen.some((m) => m.id === reminder.id));
		await second.core.close();
	});

	it("sends a reminder that came due while the service was down, once, and not a cancelled one", async () => {
		const first = await rig();
		await first.chatlog.addPerson("ana");
		const at = new Date(Date.now() + 700).toISOString();
		first.faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("reminder_create", { at, text: "atrasado" }), fauxToolCall("reminder_create", { at, text: "desistiu" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(fauxToolCall("reminder_cancel", { id: 2 }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Feito."),
		]);
		await first.core.receive(await say(first, "ana", "dois lembretes, cancela o segundo"));
		await firstBotMessages(first);
		await first.core.close();
		await new Promise((resolve) => setTimeout(resolve, 800));

		for (let i = 0; i < 2; i++) {
			const r = await rig({ path: first.path });
			await r.core.recover();
			await until(async () => ((await r.db.get("SELECT 1 FROM chat_reminders WHERE status = 'pending'")) === undefined ? true : undefined));
			assert.deepEqual(
				(await botMessages(r)).map((m) => m.text),
				["Feito.", "⏰ atrasado"],
			);
			await r.core.close();
		}
	});

	it("says it is answering from the start of the run until the answer is in the chat", async () => {
		const r = await rig();
		await r.chatlog.addPerson("ana");
		const events: unknown[] = [];
		r.core.onAnswering((on) => events.push(on));
		r.core.onMessage((m) => events.push(m.text));
		r.faux.setResponses([
			() => {
				assert.equal(r.core.answering, true);
				return fauxAssistantMessage(fauxToolCall("reminder_list", {}), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Nenhum."),
		]);
		assert.equal(r.core.answering, false);
		await r.core.receive(await say(r, "ana", "algum lembrete?"));
		await until(() => (events.length === 3 ? true : undefined));
		assert.deepEqual(events, [true, "Nenhum.", false]);
		await r.core.close();
	});

	it("reads and organizes the group's files only when the folder is set", async () => {
		const folder = join(dir, "arquivos");
		await mkdir(folder);
		await writeFile(join(folder, "lista.txt"), "pão, leite");
		// Tools reach the model in the system messages, as pi-durable declares them.
		const tools = (context: Context) =>
			context.messages
				.flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []) : []))
				.map((t) => t.name)
				.filter((n) => n === "read" || n === "bash");

		const without = await rig();
		const offered: string[][] = [];
		without.faux.setResponses([
			(context) => {
				offered.push(tools(context));
				return fauxAssistantMessage("ok");
			},
		]);
		await without.core.receive(await say(without, "ana", "oi"));
		await firstBotMessages(without);

		const r = await rig({ files: folder });
		const prompts: string[] = [];
		r.faux.setResponses([
			(context) => {
				offered.push(tools(context));
				return fauxAssistantMessage([fauxToolCall("read", { path: "lista.txt" }), fauxToolCall("bash", { command: "ls" })], {
					stopReason: "toolUse",
				});
			},
			() => fauxAssistantMessage(fauxToolCall("bash", { command: "mkdir Mercado && mv lista.txt Mercado/" }), { stopReason: "toolUse" }),
			(context) => {
				prompts.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("Pão e leite.");
			},
		]);
		await r.core.receive(await say(r, "ana", "o que tem na lista?"));
		assert.equal((await firstBotMessages(r))[0].text, "Pão e leite.");
		assert.deepEqual(offered, [[], ["read", "bash"]]);
		assert.match(prompts[0] ?? "", /pão, leite/);
		assert.match(prompts[0] ?? "", /lista\.txt\\n/);
		assert.equal(await readFile(join(folder, "Mercado", "lista.txt"), "utf8"), "pão, leite");
		await r.core.close(); // the files daemon would keep the test process alive
	});

	it("follows the group's instructions, which the bot edits too, in every request and after a compaction", async () => {
		const r = await rig({ keepRecentTokens: 1 });
		await r.chatlog.addPerson("ana");
		const prompts: string[] = [];
		const capture =
			(...answer: Parameters<typeof fauxAssistantMessage>): FauxResponseStep =>
			(context) => {
				prompts.push(JSON.stringify(context));
				return fauxAssistantMessage(...answer);
			};
		const edit = (...edits: { old?: string; new: string }[]) =>
			capture(
				edits.map((e) => fauxToolCall("instructions_edit", e)),
				{ stopReason: "toolUse" },
			);
		r.faux.setResponses([
			edit({ new: "Ana é alérgica a amendoim." }, { new: "Ana não toma café." }),
			capture("Guardei."),
			capture("Oi."),
			edit({ old: "Ana é alérgica a amendoim.", new: "" }, { old: "não está lá", new: "x" }),
			capture("Esqueci."),
			capture("Nada."),
		]);
		const ask = async (text: string) => {
			await r.core.receive(await say(r, "ana", text));
			await r.core.harness.waitForIdle(BG);
		};
		const compact = async () => {
			await r.core.harness.waitForTask(await r.core.conversation.compact(undefined, BG), BG);
			await r.core.harness.waitForIdle(BG);
		};
		await r.core.instructions.edit("ana", 1, () => "Nada de emoji.");
		await ask("lembra sempre da minha alergia, e que não tomo café");
		assert.match(prompts[0] ?? "", /Nada de emoji\./);
		// Two edits at once: neither is lost.
		const both = (await r.core.instructions.current())!;
		assert.deepEqual(both.text.split("\n").sort(), ["Ana não toma café.", "Ana é alérgica a amendoim.", "Nada de emoji."]);
		assert.equal(both.person, BOT);
		await compact();
		await ask("oi");
		assert.match(prompts[2] ?? "", /Nada de emoji\.\\nAna/);

		await ask("pode esquecer a alergia");
		assert.match(prompts[4] ?? "", /Esse trecho não está nas instruções/);
		assert.equal((await r.core.instructions.current())!.text, "Nada de emoji.\nAna não toma café.");
		await r.core.instructions.edit("ana", 2, () => "");
		await compact();
		await ask("e agora?");
		assert.doesNotMatch(prompts[5] ?? "", /Nada de emoji|Instruções que o grupo/);
		await r.core.close();
	});

	it("edits the instructions like a file: one exact place, or the end", () => {
		const text = "um\ndois\ntrês dois";
		assert.deepEqual(applyEdit("", { new: "um" }), { text: "um" });
		assert.deepEqual(applyEdit(text, { new: "quatro" }), { text: `${text}\nquatro` });
		assert.deepEqual(applyEdit(text, { old: "um\ndois", new: "1\n2" }), { text: "1\n2\ntrês dois" });
		assert.deepEqual(applyEdit(text, { old: "um", new: "" }), { text: "dois\ntrês dois" });
		assert.deepEqual(applyEdit(text, { old: "três ", new: "" }), { text: "um\ndois\ndois" });
		for (const edit of [{ old: "dois", new: "2" }, { old: "cinco", new: "5" }, { new: " " }, { new: "x".repeat(INSTRUCTIONS_CHARS) }])
			assert.ok("problem" in applyEdit(text, edit), JSON.stringify(edit).slice(0, 60));
	});

	it("tells the chat when the model fails, and when the login is what is missing", async () => {
		for (const [errorMessage, says] of [
			["401 Unauthorized: token expired", /bot login/],
			["Provider is not configured: openai-codex", /bot login/],
			["400 bad request", /o modelo falhou/],
		] as const) {
			const r = await rig();
			await r.chatlog.addPerson("ana");
			r.faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage })));
			await r.core.receive(await say(r, "ana", "oi"));
			const rows = await firstBotMessages(r);
			assert.match(rows[0].id, /^falha:/);
			assert.match(rows[0].text, says);
			await r.core.close();
		}
	});

	it("compacts after a pause, also one that began before a restart, and only when there is something to compact", async () => {
		const compactions = (r: Rig) => r.db.all<{ reason: string; blocking: number }>("SELECT reason, blocking FROM obs_compactions");
		const answers = (count: number) => Array.from({ length: count }, (_, i) => fauxAssistantMessage(`resposta ${i}`));
		const r = await rig({ keepRecentTokens: 1, idleMs: 300 });
		await r.chatlog.addPerson("ana");
		r.faux.setResponses(answers(2));
		for (const text of ["um", "dois"]) {
			await r.core.receive(await say(r, "ana", text));
			await r.core.harness.waitForIdle(BG);
		}
		assert.equal((await compactions(r)).length, 0, "compacted while the chat was active");
		await until(async () => (await compactions(r)).length === 1);
		assert.deepEqual({ ...(await compactions(r))[0] }, { reason: "manual", blocking: 0 });
		await until(async () => (await r.core.conversation.context(BG)).head?.kind === "pi.compaction");
		await r.core.close();

		// Nothing was said since: the pause is over at the start, and there is nothing left to compact.
		const again = await rig({ path: r.path, faux: r.faux, keepRecentTokens: 1, idleMs: 300 });
		await again.core.recover();
		await new Promise((resolve) => setTimeout(resolve, 600));
		assert.equal((await compactions(again)).length, 1);
		// Answered, then stopped before the pause ended: the next start finishes it.
		again.faux.setResponses(answers(1));
		await again.core.receive(await say(again, "ana", "três"));
		await again.core.harness.waitForIdle(BG);
		await again.core.close();
		const last = await rig({ path: r.path, faux: r.faux, keepRecentTokens: 1, idleMs: 300 });
		assert.equal((await compactions(last)).length, 1);
		await last.core.recover();
		await until(async () => (await compactions(last)).length === 2);
		await last.core.close();
	});

	it("compacts into the memory view", async () => {
		const r = await rig({ keepRecentTokens: 1 });
		await r.chatlog.addPerson("ana");
		const responses: FauxResponseStep[] = [];
		for (let i = 0; i < 4; i++) responses.push(fauxAssistantMessage(`resposta ${i}`));
		r.faux.setResponses(responses);
		for (let i = 0; i < 4; i++) {
			await r.core.receive(await say(r, "ana", `mensagem ${i}`));
			await r.core.harness.waitForIdle(BG);
		}
		const { conversation } = r.core;
		const id = await conversation.compact(undefined, BG);
		await r.core.harness.waitForTask(id, BG);
		await r.core.harness.waitForIdle(BG);
		const view = await conversation.context(BG);
		assert.equal(view.head?.kind, "pi.compaction");
		const summary = JSON.stringify(view.messages);
		assert.match(summary, /memoria/);
		assert.match(summary, /ana: mensagem 0/);
		const nodes = await r.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM mem_nodes");
		assert.ok(nodes!.n > 0);
		await r.core.close();
	});
});
