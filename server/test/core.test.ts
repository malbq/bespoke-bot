// End to end through pi-durable with pi-ai's faux provider: no network, no account.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	type FauxProviderHandle,
	fauxProvider,
	type FauxResponseStep,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { BOT, ChatLog, type ChatMessage, GROUP, privateChat } from "../src/chatlog.ts";
import { addressesBot, Core } from "../src/core.ts";
import { type Db, openDb } from "../src/db.ts";

const TZ = "America/Sao_Paulo";

type Rig = { db: Db; chatlog: ChatLog; core: Core; faux: FauxProviderHandle; seen: ChatMessage[]; path: string };

let dir: string;
before(async () => {
	dir = await mkdtemp(join(tmpdir(), "bot-core-"));
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});

let n = 0;
async function rig(options: { path?: string; faux?: FauxProviderHandle; keepRecentTokens?: number } = {}): Promise<Rig> {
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
		botName: "Zé",
		timeZone: TZ,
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
async function say(r: Rig, chat: string, author: string, text: string, ts = Date.now()) {
	const c = (await r.chatlog.chat(chat))!;
	const { message } = await r.chatlog.append({
		id: `m${++ids}`,
		chat,
		author,
		text,
		ts,
		to_bot: addressesBot(c, text, "Zé") ? 1 : 0,
	});
	return message;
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

const botMessages = (r: Rig, chat: string) =>
	r.db.all<ChatMessage>("SELECT * FROM chat_messages WHERE author = ? AND chat = ? ORDER BY seq", BOT, chat);

/** A response that records the context the model got. */
function recording(into: string[][], answer: string): FauxResponseStep {
	return (context) => {
		into.push(
			context.messages.map((m) =>
				typeof m.content === "string" ? m.content : m.content.map((b) => ("text" in b ? b.text : "")).join(""),
			),
		);
		return fauxAssistantMessage(answer);
	};
}

/** Wall time in TZ, as the model would write it, with seconds. */
const localIso = (at: Date) =>
	new Intl.DateTimeFormat("sv-SE", {
		timeZone: TZ,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	})
		.format(at)
		.replace(" ", "T");

describe("addressesBot", () => {
	it("answers every private message and only mentions in the group", () => {
		assert.equal(addressesBot({ kind: "private" }, "oi", "Zé"), true);
		assert.equal(addressesBot({ kind: "group" }, "oi", "Zé"), false);
		assert.equal(addressesBot({ kind: "group" }, "zé, que horas?", "Zé"), true);
		assert.equal(addressesBot({ kind: "group" }, "@Zé oi", "Zé"), true);
		assert.equal(addressesBot({ kind: "group" }, "José chegou", "Zé"), false);
	});
});

describe("core", () => {
	it("answers a private message and delivers it to the log once", async () => {
		const r = await rig();
		await r.chatlog.addPerson("ana");
		const contexts: string[][] = [];
		r.faux.setResponses([recording(contexts, "Oi, Ana!")]);

		const m = await say(r, privateChat("ana"), "ana", "oi");
		await r.core.receive(m);
		await r.core.receive(m); // a retry with the same id submits nothing new

		const [answer] = await until(async () => {
			const rows = await botMessages(r, privateChat("ana"));
			return rows.length > 0 ? rows : undefined;
		});
		assert.equal(answer.text, "Oi, Ana!");
		assert.match(answer.id, /^bot:/);
		await r.core.harness.waitForIdle(BG);
		assert.equal(r.faux.state.callCount, 1);
		assert.equal((await botMessages(r, privateChat("ana"))).length, 1);
		assert.deepEqual(
			r.seen.map((s) => s.text),
			["Oi, Ana!"],
		);
		assert.match(contexts[0].at(-1)!, /^\[ana · \d{4}-\d{2}-\d{2} \d{2}:\d{2}\] oi$/);
		assert.equal((await r.chatlog.pendingSubmissions()).length, 0);
		await r.core.close();
	});

	it("keeps group chatter as context and answers only a mention", async () => {
		const r = await rig();
		await r.chatlog.addPerson("ana");
		await r.chatlog.addPerson("bia");
		const contexts: string[][] = [];
		r.faux.setResponses([recording(contexts, "Sábado às 20h.")]);

		await r.core.receive(await say(r, GROUP, "ana", "jantar sábado às 20h?"));
		await r.core.receive(await say(r, GROUP, "bia", "fechado"));
		const conversation = await r.core.conversationFor(GROUP);
		// A write with a model message lands at once while the conversation is idle.
		const view = await conversation.context(BG);
		assert.equal(view.messages.filter((m) => m.role === "user").length, 2);
		assert.equal(r.faux.state.callCount, 0);

		await r.core.receive(await say(r, GROUP, "bia", "Zé, quando é o jantar?"));
		await until(async () => ((await botMessages(r, GROUP)).length > 0 ? true : undefined));
		assert.equal(r.faux.state.callCount, 1);
		const seen = contexts[0].join("\n");
		assert.match(seen, /\[ana · .*\] jantar sábado às 20h\?/);
		assert.match(seen, /\[bia · .*\] fechado/);
		assert.match(seen, /\[bia · .*\] Zé, quando é o jantar\?/);
		await r.core.close();
	});

	it("hands over messages a crash left out of the core", async () => {
		const first = await rig();
		await first.chatlog.addPerson("ana");
		// In the log, never submitted: the process died between the two.
		await say(first, privateChat("ana"), "ana", "ainda está aí?");
		await first.core.close();

		const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 500_000 }] });
		faux.setResponses([fauxAssistantMessage("Estou.")]);
		const second = await rig({ path: first.path, faux });
		await second.core.recover();
		const rows = await until(async () => {
			const r = await botMessages(second, privateChat("ana"));
			return r.length > 0 ? r : undefined;
		});
		assert.equal(rows[0].text, "Estou.");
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
		await first.core.receive(await say(first, privateChat("ana"), "ana", "pergunta longa"));
		await startedP;
		await first.core.close();

		const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 500_000 }] });
		faux.setResponses([fauxAssistantMessage("Resposta depois da queda.")]);
		const second = await rig({ path: first.path, faux });
		assert.equal((await botMessages(second, privateChat("ana"))).length, 0);
		await second.core.recover();
		const rows = await until(async () => {
			const r = await botMessages(second, privateChat("ana"));
			return r.length > 0 ? r : undefined;
		});
		assert.equal(rows[0].text, "Resposta depois da queda.");
		await second.core.close();
	});

	it("sets a reminder that fires in the chat and is recorded in the transcript", async () => {
		const r = await rig();
		await r.chatlog.addPerson("ana");
		const local = localIso(new Date(Date.now() + 1_500));
		r.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("lembrete_criar", { quando: local, texto: "Ana: tomar água" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Combinado.")),
		]);
		await r.core.receive(await say(r, privateChat("ana"), "ana", "me lembra de tomar água daqui a pouco"));
		const reminder = await until(async () => {
			const rows = await r.db.all<ChatMessage>("SELECT * FROM chat_messages WHERE id LIKE 'lembrete:%'");
			return rows[0];
		});
		assert.equal(reminder.text, "⏰ Ana: tomar água");
		assert.equal(reminder.chat, privateChat("ana"));
		const status = await until(async () => {
			const row = await r.db.get<{ status: string }>("SELECT status FROM chat_reminders");
			return row?.status === "sent" ? row.status : undefined;
		});
		assert.equal(status, "sent");
		const conversation = await r.core.conversationFor(privateChat("ana"));
		const view = await conversation.context(BG);
		assert.ok(view.messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("lembrete enviado por você")));
		await r.core.close();
	});

	it("keeps a reminder across a restart", async () => {
		const first = await rig();
		await first.chatlog.addPerson("ana");
		const local = localIso(new Date(Date.now() + 2_000));
		first.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("lembrete_criar", { quando: local, texto: "reunião" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxText("Marcado.")),
		]);
		await first.core.receive(await say(first, privateChat("ana"), "ana", "me lembra da reunião"));
		await until(async () => ((await botMessages(first, privateChat("ana"))).some((m) => m.text === "Marcado.") ? true : undefined));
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

	it("tells the chat when the model fails", async () => {
		const r = await rig();
		await r.chatlog.addPerson("ana");
		const failure = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Unauthorized: token expired" });
		r.faux.setResponses([failure, failure, failure, failure, failure]);
		await r.core.receive(await say(r, privateChat("ana"), "ana", "oi"));
		const rows = await until(async () => {
			const rows = await botMessages(r, privateChat("ana"));
			return rows.length > 0 ? rows : undefined;
		}, 30_000);
		assert.match(rows[0].id, /^falha:/);
		assert.match(rows[0].text, /bot login/);
		await r.core.close();
	});

	it("compacts into the memory view", async () => {
		const r = await rig({ keepRecentTokens: 1 });
		await r.chatlog.addPerson("ana");
		const responses: FauxResponseStep[] = [];
		for (let i = 0; i < 4; i++) responses.push(fauxAssistantMessage(`resposta ${i}`));
		r.faux.setResponses(responses);
		for (let i = 0; i < 4; i++) {
			await r.core.receive(await say(r, privateChat("ana"), "ana", `mensagem ${i}`));
			await r.core.harness.waitForIdle(BG);
		}
		const conversation = await r.core.conversationFor(privateChat("ana"));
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

