// The core: pi-durable over the shared SQLite file. There is one chat, the group, and it is the root conversation.
// The bot answers every message of every person.
//
// Path of a message: the gateway appends it to the chat log (`submitted = 0`), then `receive()` submits it to the
// conversation with the message id as `requestId`, then marks it submitted. A crash between the two is repaired at
// start by `recover()`, and the `requestId` keeps the retry from submitting twice. A message that arrives while the
// bot is still answering joins that run (`steer`), so the bot answers what came in meanwhile in one go.
//
// Path of an answer: an `afterRun` hook asks for a `bot.deliver` task, which appends `bot:<entryId>` to the log
// (idempotent by id), tells the listeners (gateway, push), and ends. A crash in between reruns the phase.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	type Conversation,
	createRegistry,
	defineExtension,
	defineTask,
	defineTool,
	GenerationTask,
	Harness,
	type HarnessSettings,
	hook,
	hookTask,
	type ModelRef,
	type Report as DurableReport,
	section,
	type Submission,
	type TaskId,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { obj, str } from "@earendil-works/pi-schema";
import { BOT, type ChatLog, type ChatMessage } from "./chatlog.ts";
import type { Db } from "./db.ts";
import { Compactor, type Report } from "./memory/compactor.ts";
import { createMemoryExtension } from "./memory/extension.ts";
import { CHAT_ENTRY, type ChatEntryData } from "./memory/items.ts";
import { formatTime, parseLocalTime } from "./memory/text.ts";
import { MemoryTree } from "./memory/tree.ts";

export type CoreOptions = {
	db: Db;
	chatlog: ChatLog;
	models: Models | (() => Models);
	model: ModelRef;
	/** The cheaper model of the memory's lines and summaries; without it, the memory cuts text instead. */
	compactorModel?: ModelRef;
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
	botName: string;
	timeZone: string;
	/** Bytes the memory view may take; the doc's ~150K tokens. */
	viewCapBytes?: number;
	/** Compaction over the defaults below, for tests. */
	compaction?: HarnessSettings["compaction"];
	now?: () => number;
	report?: Report;
	context?: Context;
};

/** Compaction from the doc: compact at 360K tokens (or 80% of a smaller window), keep 40K recent, start 30K early. */
export const TRIGGER_TOKENS = 360_000;
const KEEP_RECENT_TOKENS = 40_000;
const BACKGROUND_TOKENS = 30_000;

/** The text blocks of an assistant message. */
function answerText(model: unknown): string {
	const message = (model as { role?: string; content?: unknown }[] | undefined)?.[0];
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return "";
	return message.content
		.filter((b: { type?: string }) => b.type === "text")
		.map((b: { text?: string }) => b.text ?? "")
		.join("")
		.trim();
}

type Listener = (message: ChatMessage) => void;

/** pi-durable IDs are branded numbers; ours come back from SQL as text. */
const idFromText = <I>(text: string) => Number(text) as unknown as I;

export class Core {
	readonly harness: Harness;
	readonly chatlog: ChatLog;
	readonly tree: MemoryTree;
	readonly #options: CoreOptions;
	readonly #listeners = new Set<Listener>();
	readonly #context: Context;
	#deliver!: (id: string, text: string, ts: number) => Promise<ChatMessage>;
	#lastNotice = 0;
	#closing = false;

	private constructor(harness: Harness, tree: MemoryTree, options: CoreOptions) {
		this.harness = harness;
		this.tree = tree;
		this.chatlog = options.chatlog;
		this.#options = options;
		this.#context = options.context ?? BACKGROUND_CONTEXT;
	}

	static async open(options: CoreOptions): Promise<Core> {
		const context = options.context ?? BACKGROUND_CONTEXT;
		const report: Report = options.report ?? ((message, error) => console.error(message, error ?? ""));
		const models = typeof options.models === "function" ? options.models : () => options.models as Models;
		const { chatlog, timeZone, botName, db } = options;
		const now = options.now ?? Date.now;

		const tree = new MemoryTree(db, timeZone);
		await tree.init();
		const compactor = new Compactor(models, options.compactorModel, timeZone, report);

		// Set once the Harness is open; tools and tasks run only after that.
		let core: Core | undefined;
		const self = () => {
			if (core === undefined) throw new Error("core is not open yet");
			return core;
		};

		const deliver = async (id: string, text: string, ts: number) => {
			const { message } = await chatlog.append({ id, author: BOT, text, ts });
			// Also when the message was already there: a crash may have come before the listeners heard of it.
			self().#emit(message);
			return message;
		};

		const DeliverAnswer = defineTask<{ entryId: string; text: string }, { phase: "deliver" }, null>({
			name: "bot.deliver",
			version: 1,
			initial: () => ({ phase: "deliver" }),
			phases: {
				deliver: async (task, runtime, ctx) => {
					await deliver(`bot:${task.input.entryId}`, task.input.text, runtime.now());
					await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
				},
			},
			abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
		});

		// Reminders are ours, built on pi-durable's durable tasks: the task sleeps (stored, survives restarts) until
		// the time, then posts the text in the chat.
		const Reminder = defineTask<{ text: string; at: number }, { phase: "wait" } | { phase: "deliver" }, null>({
			name: "bot.reminder",
			version: 1,
			initial: () => ({ phase: "wait" }),
			phases: {
				wait: (task, runtime, ctx) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, ctx),
				deliver: async (task, runtime, ctx) => {
					const { text } = task.input;
					const message = await deliver(`lembrete:${task.id}`, `⏰ ${text}`, runtime.now());
					const handle = await runtime.conversation(runtime.conversationId, ctx);
					const data: ChatEntryData = { author: BOT, text: message.text, ts: message.ts, messageId: message.id };
					await runtime.commit(async (tx) => {
						// So the bot knows it reminded: in the transcript, and in the memory through the chat entry.
						await handle?.admit(tx, {
							type: "write",
							entry: {
								kind: CHAT_ENTRY,
								data,
								model: [
									{
										role: "user",
										content: `[${botName} · ${formatTime(message.ts, timeZone)}] (lembrete enviado por você) ${text}`,
										timestamp: message.ts,
									},
								],
							},
						});
						return { status: "terminal", outcome: { status: "completed", result: null } };
					}, ctx);
					await db.run("UPDATE chat_reminders SET status = 'sent' WHERE task_id = ?", String(task.id));
				},
			},
			abort: async (task, runtime, ctx) => {
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
				await db.run("UPDATE chat_reminders SET status = 'cancelled' WHERE task_id = ? AND status = 'pending'", String(task.id));
			},
		});

		const text = (t: string, isError = false) => ({ output: [{ type: "text" as const, text: t }], isError });

		const remind = defineTool({
			name: "lembrete_criar",
			description: "Marca um lembrete: na hora, o bot manda o texto no chat. Use quando alguém pedir para ser lembrado de algo.",
			parameters: obj({
				quando: str({ description: `Data e hora ISO 8601 no fuso ${timeZone}, como 2026-12-20T09:00` }),
				texto: str({ description: "O que lembrar, como será enviado, com o nome de quem pediu se for o caso" }),
			}),
			replay: "safe",
			execute: async (args, api, ctx) => {
				const at = parseLocalTime(args.quando, timeZone);
				if (Number.isNaN(at)) return text("Data inválida; use ISO 8601, como 2026-12-20T09:00.", true);
				if (at <= api.now()) return text(`Esse horário já passou (agora são ${formatTime(api.now(), timeZone)}).`, true);
				const taskId = await api.createTask(
					Reminder,
					{ text: args.texto.trim(), at },
					{ ownership: { kind: "conversation" }, background: true, key: "lembrete" },
					ctx,
				);
				await db.run(
					"INSERT OR IGNORE INTO chat_reminders (task_id, at, text, created_at) VALUES (?, ?, ?, ?)",
					String(taskId),
					at,
					args.texto.trim(),
					api.now(),
				);
				return text(`Lembrete ${String(taskId)} marcado para ${formatTime(at, timeZone)}.`);
			},
		});

		const reminders = defineTool({
			name: "lembretes",
			description: "Lista os lembretes pendentes, com o id de cada um.",
			parameters: obj({}),
			execute: async () => {
				const rows = await db.all<{ task_id: string; at: number; text: string }>(
					"SELECT task_id, at, text FROM chat_reminders WHERE status = 'pending' ORDER BY at",
				);
				if (rows.length === 0) return text("Nenhum lembrete pendente.");
				return text(rows.map((r) => `${r.task_id} · ${formatTime(r.at, timeZone)} · ${r.text}`).join("\n"));
			},
		});

		const cancel = defineTool({
			name: "lembrete_cancelar",
			description: "Cancela um lembrete pendente pelo id (veja a ferramenta lembretes).",
			parameters: obj({ id: str() }),
			execute: async (args, _api, ctx) => {
				const row = await db.get<{ task_id: string }>(
					"SELECT task_id FROM chat_reminders WHERE task_id = ? AND status = 'pending'",
					args.id.trim(),
				);
				if (row === undefined) return text(`Não há lembrete pendente ${args.id}.`, true);
				await self().harness.abortTask(idFromText<TaskId>(row.task_id), ctx);
				await db.run("UPDATE chat_reminders SET status = 'cancelled' WHERE task_id = ?", row.task_id);
				return text(`Lembrete ${row.task_id} cancelado.`);
			},
		});

		const Persona = defineExtension({
			name: "bot",
			sections: [
				section(
					"persona",
					async () => {
						const names = (await chatlog.people()).map((p) => p.name).join(", ") || "ninguém ainda";
						// Only the day, so the prompt (and the provider's cache) changes once a day, not every request.
						const today = formatTime(now(), timeZone).slice(0, 10);
						return [
							`Você é ${botName}, o assistente de um chat em grupo. Pessoas no grupo: ${names}. Todos leem tudo o que se diz aqui.`,
							`Cada mensagem chega como "[Autor · AAAA-MM-DD HH:MM] texto", no fuso ${timeZone}, e você responde a todas. Se chegaram várias desde a sua última resposta, responda numa só.`,
							"Responda só com o texto da resposta, sem esse prefixo, em português, curto como num chat. Trate cada pessoa pelo nome quando for preciso deixar claro com quem fala.",
							`Hoje é ${today}.`,
						].join("\n");
					},
					{ tag: false },
				),
			],
			hooks: [
				hook(GenerationTask, {
					afterRun: async (run, api, ctx) => {
						const entry = await api.entry(run.answer, ctx);
						const answer = answerText(entry?.model);
						if (answer === "") return undefined;
						return { tasks: [hookTask(DeliverAnswer, { entryId: String(run.answer), text: answer })] };
					},
				}),
			],
			tasks: [DeliverAnswer, Reminder],
			tools: [remind, reminders, cancel],
		});

		const registry = createRegistry();
		registry.install(Persona);
		registry.install(createMemoryExtension({ tree, compactor, viewCapBytes: options.viewCapBytes ?? 450_000, report }));

		const compactionFor = () => {
			const model = models().getModel(options.model.provider, options.model.modelId);
			const window = model?.contextWindow ?? 272_000;
			const trigger = Math.min(TRIGGER_TOKENS, Math.floor(window * 0.8));
			return {
				enabled: true,
				modelOverrides: {
					[`${options.model.provider}/${options.model.modelId}`]: {
						reserveTokens: window - trigger,
						keepRecentTokens: KEEP_RECENT_TOKENS,
						backgroundTokens: BACKGROUND_TOKENS,
					},
				},
				...options.compaction,
			};
		};

		const storage = await SqliteStorage.open(db, { prefix: "pi_" });
		const harness = await Harness.open(
			storage,
			{
				models: options.models,
				registry,
				identity: { attribution: null },
				now: options.now,
				settings: () => ({
					compaction: compactionFor(),
					retry: { maxRetries: 3 },
					// A failed run must not strand the messages queued behind it.
					afterFailedRun: "continue",
				}),
				onReport: (r: DurableReport) => report(`durable: ${r.kind}`, r.error),
			},
			context,
		);
		core = new Core(harness, tree, options);
		core.#deliver = deliver;
		await core.#syncAgent();
		return core;
	}

	/** Listeners hear every message the bot appends to the log (answers, reminders, failure notices). */
	onMessage(listener: Listener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(message: ChatMessage) {
		for (const listener of this.#listeners) {
			try {
				listener(message);
			} catch (error) {
				(this.#options.report ?? console.error)("listener failed", error);
			}
		}
	}

	get #agent() {
		return { model: this.#options.model, thinkingLevel: this.#options.thinkingLevel ?? "medium" } as const;
	}

	/** The group's conversation: pi-durable's root, created on first use, the same one after every restart. */
	conversation(): Promise<Conversation> {
		return this.harness.root(this.#context, { agent: this.#agent });
	}

	/** The model is stored in the conversation: bring it to the configured one after a change of settings. */
	async #syncAgent() {
		const conversation = await this.conversation();
		const agent = await conversation.agent(this.#context);
		const want = this.#agent;
		if (
			agent.model?.provider !== want.model.provider ||
			agent.model?.modelId !== want.model.modelId ||
			agent.thinkingLevel !== want.thinkingLevel
		) {
			await conversation.configure(want, this.#context);
		}
	}

	/** Hands a person's message, already in the log, to the conversation. Safe to repeat. */
	async receive(message: ChatMessage): Promise<void> {
		if (message.author === BOT) return;
		const conversation = await this.conversation();
		const data: ChatEntryData = { author: message.author, text: message.text, ts: message.ts, messageId: message.id };
		const content = `[${message.author} · ${formatTime(message.ts, this.#options.timeZone)}] ${message.text}`;
		const submission = await conversation.submit(
			{ type: "input", content, entry: { kind: CHAT_ENTRY, data }, requestId: message.id, whenBusy: "steer" },
			this.#context,
		);
		await this.chatlog.markSubmitted(message.id);
		void this.#noticeFailure(submission, message);
	}

	/**
	 * Tells the chat when a message ends without an answer, so a model error or an expired login is not silence. Held
	 * in memory only: after a restart, a request that fails says nothing (the log has it).
	 */
	async #noticeFailure(submission: Submission, message: ChatMessage) {
		try {
			const settled = await submission.wait(this.#context);
			if (settled.status !== "unanswered" || settled.reason === "aborted" || settled.reason === "reset") return;
			const detail = JSON.stringify(settled.detail ?? "");
			(this.#options.report ?? console.error)(`run for ${message.id} ended without an answer: ${settled.reason}`, detail);
			// Messages that shared the failed run settle together: one notice for them.
			if (Date.now() - this.#lastNotice < 30_000) return;
			this.#lastNotice = Date.now();
			const why = /oauth|auth|login|credential|401|403/i.test(detail)
				? "o login do ChatGPT precisa ser refeito (bot login)"
				: settled.reason === "turn_limit"
					? "passei do limite de passos"
					: "o modelo falhou";
			await this.#deliver(`falha:${message.id}`, `Não consegui responder: ${why}.`, Date.now());
		} catch (error) {
			// Closing ends every wait; that is not a failure of the request.
			if (!this.#closing) (this.#options.report ?? console.error)(`failure notice for ${message.id}`, error);
		}
	}

	/** At start: hand over what a crash left between the log and the core, then continue unfinished work. */
	async recover(): Promise<void> {
		for (const message of await this.chatlog.pendingSubmissions()) await this.receive(message);
		this.harness.resume();
	}

	async close(): Promise<void> {
		this.#closing = true;
		await this.harness.close(this.#context);
	}
}
