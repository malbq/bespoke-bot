// End to end through pi-durable with pi-ai's faux provider: no network, no account.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	type FauxProviderHandle,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { BOT, ChatLog, type ChatMessage, DEFAULT_CHAT } from "../src/chatlog.ts";
import { Core, triggerTokens, viewCapBytes } from "../src/core.ts";
import { type Db, openDb } from "../src/db.ts";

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
async function say(r: Rig, author: string, text: string, chat = DEFAULT_CHAT, ts = Date.now()) {
	return (await r.chatlog.append({ id: `m${++ids}`, chat, entry_id: null, author, text, ts })).message;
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

const botMessages = (r: Rig, chat = DEFAULT_CHAT) =>
	r.db.all<ChatMessage>("SELECT * FROM chat_messages WHERE author = ? AND chat = ? ORDER BY seq", BOT, chat);
const firstBotMessages = (r: Rig, chat = DEFAULT_CHAT, count = 1) =>
	until(async () => {
		const rows = await botMessages(r, chat);
		return rows.length >= count ? rows : undefined;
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

describe("view cap", () => {
	it("is half the compaction trigger, in bytes", () => {
		assert.equal(triggerTokens(500_000), 360_000);
		assert.equal(viewCapBytes(triggerTokens(500_000)), 540_000);
		assert.equal(triggerTokens(272_000), 217_600);
		assert.equal(viewCapBytes(triggerTokens(272_000)), 326_400);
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
		assert.match(contexts[0].at(-1)!, /^\[ana · \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z\] oi$/);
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
		const second = contexts[1].join("\n");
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
		await r.chatlog.addPerson("ana");
		const local = new Date(Date.now() + 1_500).toISOString();
		r.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("lembrete_criar", { quando: local, texto: "Ana: tomar água" }), { stopReason: "toolUse" }),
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
		const view = await (await r.core.conversationFor()).context(BG);
		assert.ok(view.messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("lembrete enviado por você")));
		await r.core.close();
	});

	it("tells the model each person's time zone, and takes only instants", async () => {
		const r = await rig();
		await r.chatlog.addPerson("bia");
		const device = await r.chatlog.pairDevice(await r.chatlog.createPairingCode("ana"), Buffer.alloc(32, 1), "teste");
		await r.chatlog.touchDevice(device!.id, "America/Sao_Paulo");
		let prompt = "";
		r.faux.setResponses([
			(context) => {
				prompt = JSON.stringify(context);
				return fauxAssistantMessage(fauxToolCall("lembrete_criar", { quando: "2099-01-01T09:00", texto: "sem fuso" }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage(fauxToolCall("lembrete_criar", { quando: "2099-01-01T09:00-03:00", texto: "com fuso" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Pronto."),
		]);
		await r.core.receive(await say(r, "ana", "me lembra às 9h"));
		await until(async () => ((await botMessages(r)).some((m) => m.text === "Pronto.") ? true : undefined));
		assert.match(prompt, /ana \(America\/Sao_Paulo, UTC-03:00\)/);
		assert.match(prompt, /bia \(fuso desconhecido\)/);
		assert.match(prompt, /\[ana · \d{4}-\d{2}-\d{2}T\d{2}:\d{2}-03:00\] me lembra/);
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
			fauxAssistantMessage(fauxToolCall("lembrete_criar", { quando: local, texto: "reunião" }), { stopReason: "toolUse" }),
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

	it("keeps chats apart, and a specialized chat gets its instructions", async () => {
		const r = await rig();
		await r.chatlog.addPerson("ana");
		const contexts: string[][] = [];
		const prompts: string[] = [];
		const capture =
			(answer: string): FauxResponseStep =>
			(context) => {
				prompts.push(JSON.stringify(context));
				contexts.push(context.messages.map((m) => textOf(m.content)));
				return fauxAssistantMessage(answer);
			};
		r.faux.setResponses([capture("Anotado."), capture("Receita de bolo.")]);
		await r.core.receive(await say(r, "ana", "a senha do wifi é 1234"));
		await firstBotMessages(r);
		await r.core.harness.waitForIdle(BG);

		await r.core.createChat({ id: "cozinha", title: "Cozinha", instructions: "Você só fala de receitas." });
		await r.core.receive(await say(r, "ana", "uma receita de bolo?", "cozinha"));
		const [answer] = await firstBotMessages(r, "cozinha");
		assert.equal(answer.text, "Receita de bolo.");
		assert.equal(answer.chat, "cozinha");
		// The new chat never saw what was said in the first one.
		assert.doesNotMatch(contexts[1].join("\n"), /wifi/);
		assert.match(prompts[1], /Você só fala de receitas\./);
		assert.match(prompts[1], /Cozinha/);
		assert.doesNotMatch(prompts[0], /receitas/);
		// Chats and conversations survive a restart, linked as they were.
		const before = String((await r.core.conversationFor("cozinha")).id);
		await r.core.close();
		const again = await rig({ path: r.path });
		assert.deepEqual(
			(await again.chatlog.chats()).map((c) => c.id),
			[DEFAULT_CHAT, "cozinha"],
		);
		const stored = (await again.chatlog.chat("cozinha"))!.conversation_id;
		assert.equal(stored, before);
		assert.equal(String((await again.core.conversationFor("cozinha")).id), before);
		await again.core.close();
	});

	it("branches a chat at a message: history up to there, then its own way", async () => {
		const r = await rig();
		await r.chatlog.addPerson("ana");
		const contexts: string[][] = [];
		r.faux.setResponses([
			recording(contexts, "Praia ou serra?"),
			recording(contexts, "Serra, então."),
			recording(contexts, "Praia no ramo."),
		]);
		const first = await say(r, "ana", "vamos viajar em janeiro");
		await r.core.receive(first);
		await firstBotMessages(r);
		await r.core.harness.waitForIdle(BG);
		await r.core.receive(await say(r, "ana", "prefiro serra"));
		await firstBotMessages(r, DEFAULT_CHAT, 2);
		await r.core.harness.waitForIdle(BG);

		// Branch at the first message: the branch knows about the trip, not about "serra".
		const branch = await r.core.branchChat({ id: "viagem-praia", title: "Viagem: praia", from: DEFAULT_CHAT, atMessage: first.id });
		assert.equal(branch.parent, DEFAULT_CHAT);
		await r.core.receive(await say(r, "ana", "e se for praia?", "viagem-praia"));
		await firstBotMessages(r, "viagem-praia");
		const seen = contexts[2].join("\n");
		assert.match(seen, /vamos viajar em janeiro/);
		assert.doesNotMatch(seen, /prefiro serra/);
		assert.match(seen, /e se for praia\?/);
		// The parent never sees the branch.
		const parent = await (await r.core.conversationFor()).context(BG);
		assert.doesNotMatch(JSON.stringify(parent.messages), /e se for praia/);
		await r.core.close();
	});

	it("gives a branch the memory its parent had at the branch point", async () => {
		const r = await rig({ keepRecentTokens: 1 });
		await r.chatlog.addPerson("ana");
		const responses: FauxResponseStep[] = [];
		for (let i = 0; i < 6; i++) responses.push(fauxAssistantMessage(`resposta ${i}`));
		r.faux.setResponses(responses);
		const sent: ChatMessage[] = [];
		for (let i = 0; i < 4; i++) {
			sent.push(await say(r, "ana", `mensagem ${i}`));
			await r.core.receive(sent[i]);
			await r.core.harness.waitForIdle(BG);
		}
		const conversation = await r.core.conversationFor();
		await r.core.harness.waitForTask(await conversation.compact(undefined, BG), BG);
		await r.core.harness.waitForIdle(BG);
		const parentView = (await r.core.tree.view(String(conversation.id))).map((n) => n.text);
		assert.ok(parentView.length > 0);

		// Branch at the last message: the branch includes it, not the answer that came after.
		const branch = await r.core.branchChat({ id: "ramo", title: "Ramo", from: DEFAULT_CHAT, atMessage: sent[3].id });
		const branchView = (await r.core.tree.view(branch.conversation_id!)).map((n) => n.text);
		assert.deepEqual(
			branchView,
			parentView.filter((t) => !/resposta 3/.test(t)),
		);
		// Branch at the first message: only that message.
		const early = await r.core.branchChat({ id: "cedo", title: "Cedo", from: DEFAULT_CHAT, atMessage: sent[0].id });
		const earlyView = (await r.core.tree.view(early.conversation_id!)).map((n) => n.text);
		assert.ok(
			earlyView.every((t) => /mensagem 0/.test(t)),
			JSON.stringify(earlyView),
		);
		await r.core.close();
	});

	it("tells the chat when the model fails", async () => {
		const r = await rig();
		await r.chatlog.addPerson("ana");
		const failure = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Unauthorized: token expired" });
		r.faux.setResponses([failure, failure, failure, failure, failure]);
		await r.core.receive(await say(r, "ana", "oi"));
		const rows = await firstBotMessages(r);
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
			await r.core.receive(await say(r, "ana", `mensagem ${i}`));
			await r.core.harness.waitForIdle(BG);
		}
		const conversation = await r.core.conversationFor();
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
