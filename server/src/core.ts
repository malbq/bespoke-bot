// The core: pi-durable over the shared SQLite file. There is one chat, with everyone in it, and it is pi-durable's root
// conversation. The bot answers every message of every person.
//
// Path of a message: the gateway appends it to the chat log (`submitted = 0`), then `receive()` submits it to the
// conversation with the message id as `requestId`, then marks it submitted. A crash between the two is repaired at
// start by `recover()`, and the `requestId` keeps the retry from submitting twice. A message that arrives while the
// bot is still answering joins that run (`steer`), so the bot answers what came in meanwhile in one go.
//
// Path of an answer: an `afterRun` hook asks for a `bot.deliver` task, which appends `bot:<entryId>` to the log
// (idempotent by id), tells the listeners (gateway, push), and ends. A crash in between reruns the phase.
import { readFile } from "node:fs/promises";
import { BACKGROUND_CONTEXT as CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	type Conversation,
	createRegistry,
	type Report as DurableReport,
	defineExtension,
	defineTask,
	defineTool,
	GenerationTask,
	Harness,
	type HarnessSettings,
	hook,
	hookTask,
	LiveDoc,
	type ModelRef,
	type Submission,
	section,
	ToolTask,
} from "@earendil-works/pi-durable";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { Attachments } from "./attachments.ts";
import { BOT, type ChatLog, type ChatMessage } from "./chatlog.ts";
import type { Db } from "./db.ts";
import { createFilesExtension, filesEnv } from "./files.ts";
import { createInstructionsExtension, Instructions } from "./instructions.ts";
import { Compactor, type Report } from "./memory/compactor.ts";
import { createMemoryExtension } from "./memory/extension.ts";
import { CHAT_ENTRY, type ChatEntryData } from "./memory/items.ts";
import { MemoryTree } from "./memory/tree.ts";
import { Obs } from "./obs.ts";
import { type Reminder, Reminders } from "./reminders.ts";
import type { Services } from "./services.ts";
import { addDuration, formatTime, offsetOf, parseDuration, parseInstant } from "./time.ts";

type CoreOptions = {
	db: Db;
	chatlog: ChatLog;
	models: Models;
	model: ModelRef;
	/** The cheaper model of the memory's lines and summaries; without it, the memory cuts text instead. */
	compactorModel?: ModelRef;
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
	/** Bytes the memory view may take. Default: a third of the context (see `contextSizes`). */
	viewCapBytes?: number;
	/** The folder of files the bot may read; without it, no file tools. */
	files?: string;
	/** The Linux user the file tools run as (through sudo); without it, the service's own user. */
	filesUser?: string;
	/** The chat's copy of every file sent in it; without it, people cannot send files. */
	chatFiles?: string;
	/** The outside services (`bot service`); their tools change while the bot runs. */
	services?: Services;
	/** Compaction over the defaults below, for tests. */
	compaction?: HarnessSettings["compaction"];
	/** How long without a model request until the chat compacts, for tests. Default: 30 minutes. */
	idleMs?: number;
	now?: () => number;
	report?: Report;
};

/**
 * The context, in three parts of 40K tokens: the memory view, the older messages (the next to be compacted) and the
 * recent ones, which a compaction keeps whole. Full at 120K, or at what leaves 20% of a smaller window: then a
 * compaction starts in the background, and an answer waits for it only past the limit, 10K above. Far below the window:
 * messages come hours apart, after the prompt cache expired, so those answers pay for the whole context.
 */
const LIMIT_TOKENS = 130_000;
const BACKGROUND_TOKENS = 10_000;
/** The view is measured in bytes; at 3 bytes a token the count errs high, since text runs 3 to 4 bytes a token. */
const BYTES_PER_TOKEN = 3;
const DEFAULT_WINDOW = 272_000;

/** The sizes of the context, for a model's window in tokens. */
export function contextSizes(contextWindow: number) {
	const limit = Math.min(LIMIT_TOKENS, Math.floor(contextWindow * 0.8));
	const start = limit - BACKGROUND_TOKENS;
	const part = Math.floor(start / 3);
	return { limit, start, keepRecent: part, viewCapBytes: part * BYTES_PER_TOKEN };
}

/**
 * After this long without a model request the prompt cache is gone (the provider promises 30 minutes), and compacting
 * breaks nothing: the next answer pays for a smaller context. Not sooner: the compactor is another model, with no use for
 * the cache, and a message could still come in time to use it.
 */
const IDLE_MS = 30 * 60_000;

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

export class Core {
	readonly harness: Harness;
	/** The chat's conversation. */
	readonly conversation: Conversation;
	readonly tree: MemoryTree;
	readonly obs: Obs;
	readonly instructions: Instructions;
	/** Files sent in the chat; undefined without the files' folder. */
	readonly attachments?: Attachments;
	readonly #picture?: (path: string, mime: string) => Promise<ImageContent | undefined>;
	readonly #chatlog: ChatLog;
	readonly #reminders: Reminders;
	readonly #report: Report;
	readonly #closeFiles?: () => Promise<void>;
	readonly #closeServices?: () => void;
	readonly #listeners = new Set<(message: ChatMessage) => void>();
	readonly #answeringListeners = new Set<(on: boolean) => void>();
	#answering = false;
	#lastNotice = 0;
	#closing = false;
	readonly #idleMs: number;
	readonly #now: () => number;
	#idle: NodeJS.Timeout | undefined;

	private constructor(parts: {
		harness: Harness;
		conversation: Conversation;
		tree: MemoryTree;
		obs: Obs;
		instructions: Instructions;
		chatlog: ChatLog;
		reminders: Reminders;
		report: Report;
		closeFiles?: () => Promise<void>;
		closeServices?: () => void;
		attachments?: Attachments;
		picture?: (path: string, mime: string) => Promise<ImageContent | undefined>;
		idleMs: number;
		now: () => number;
	}) {
		this.harness = parts.harness;
		this.conversation = parts.conversation;
		this.tree = parts.tree;
		this.obs = parts.obs;
		this.instructions = parts.instructions;
		this.#chatlog = parts.chatlog;
		this.#reminders = parts.reminders;
		this.#report = parts.report;
		this.#closeFiles = parts.closeFiles;
		this.#closeServices = parts.closeServices;
		this.attachments = parts.attachments;
		this.#picture = parts.picture;
		this.#idleMs = parts.idleMs;
		this.#now = parts.now;
	}

	static async open(options: CoreOptions): Promise<Core> {
		const { chatlog, db, models, model, thinkingLevel = "medium", now = Date.now } = options;
		const log: Report = options.report ?? ((message, error) => console.error(message, error ?? ""));
		const obs = new Obs(db, log);
		const report: Report = (message, error) => {
			log(message, error);
			void obs.event("error", `${message} ${error instanceof Error ? error.message : (error ?? "")}`.trim());
		};

		const tree = new MemoryTree(db);
		await tree.init();
		const compactor = new Compactor(models, options.compactorModel, report);
		// Joins two edits of the instructions made at the same time, with the bot's model.
		const instructions = new Instructions(db, async (prompt) => {
			const chosen = models.getModel(model.provider, model.modelId);
			if (chosen === undefined) return undefined;
			try {
				const message = await models.completeSimple(chosen, { messages: [{ role: "user", content: prompt, timestamp: now() }] });
				await obs.request("instructions", message, undefined);
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					report(`instructions: ${message.stopReason} ${message.errorMessage ?? ""}`);
					return undefined;
				}
				return message.content
					.filter((b) => b.type === "text")
					.map((b) => (b as { text: string }).text)
					.join("");
			} catch (error) {
				report("instructions: merge failed", error);
				return undefined;
			}
		});

		// Set once the Harness is open; tools, tasks and reminders run only after that.
		let core: Core | undefined;
		const self = () => {
			if (core === undefined) throw new Error("core is not open yet");
			return core;
		};

		const DeliverAnswer = defineTask<{ entryId: string; text: string }, { phase: "deliver" }, null>({
			name: "bot.deliver",
			version: 2,
			initial: () => ({ phase: "deliver" }),
			phases: {
				deliver: async (task, runtime, ctx) => {
					await self().#say(`bot:${task.input.entryId}`, task.input.text, runtime.now());
					await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
				},
			},
			abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
		});

		const reminders = new Reminders({
			db,
			now,
			report,
			fire: async (reminder) => {
				if (reminder.task === 1) await self().#routine(reminder, now());
				else await self().#remind(reminder, now());
				await obs.event("reminder", `${reminder.task === 1 ? "rotina" : "lembrete"} ${reminder.id}, atraso ${now() - reminder.at} ms`);
			},
		});

		const text = (t: string, isError = false) => ({ output: [{ type: "text" as const, text: t }], isError });

		const remind = defineTool({
			name: "reminder_create",
			description:
				"Marca um lembrete (na hora, o bot manda o texto no chat) ou uma rotina (na hora, você recebe o texto como um pedido e faz o que ele diz, como conferir algo ou mandar um resumo). Os dois podem se repetir. Use quando alguém pedir.",
			parameters: obj({
				at: str({
					description:
						"Data e hora (da primeira vez, se repetir) com o deslocamento do fuso de quem pediu, como 2026-12-20T09:00-03:00, ou em UTC, como 2026-12-20T12:00Z",
				}),
				text: str({
					description:
						"O lembrete, como será enviado, com o nome de quem pediu se for o caso; numa rotina, o que fazer, para quem e por quê, já que na hora você só terá este texto",
				}),
				task: opt(bool({ description: "true para uma rotina" })),
				every: opt(
					str({
						description:
							"Para repetir: o intervalo em ISO 8601, como P1D (todo dia), P1W (toda semana), P1M (todo mês) ou PT6H; no mínimo 1 hora",
					}),
				),
			}),
			replay: "safe",
			execute: async (args, api) => {
				const at = parseInstant(args.at);
				if (Number.isNaN(at)) return text("Data inválida; use data e hora com Z ou deslocamento, como 2026-12-20T09:00-03:00.", true);
				const offset = await chatlog.askerOffset();
				if (at <= api.now()) return text(`Esse horário já passou (agora são ${formatTime(api.now(), offset)}).`, true);
				const every = args.every?.trim().toUpperCase();
				const duration = every === undefined ? undefined : parseDuration(every);
				if (every !== undefined && duration === undefined)
					return text("Intervalo inválido; use ISO 8601, como P1D, P1W, P1M ou PT6H.", true);
				if (duration !== undefined && addDuration(at, duration, 1, 0) - at < 3_600_000)
					return text("O intervalo mínimo é de 1 hora.", true);
				const task = args.task === true;
				const { id } = await reminders.add(String(api.taskId), at, args.text.trim(), { task, every, offset: offsetOf(args.at) });
				return text(
					`${task ? "Rotina" : "Lembrete"} ${id} marcado para ${formatTime(at, offset)}${every ? `, repetindo a cada ${every}` : ""}.`,
				);
			},
		});

		const list = defineTool({
			name: "reminder_list",
			description: "Lista os lembretes e as rotinas pendentes, com o id de cada um.",
			parameters: obj({}),
			execute: async () => {
				const rows = await reminders.pending();
				if (rows.length === 0) return text("Nenhum lembrete pendente.");
				const offset = await chatlog.askerOffset();
				const line = (r: Reminder) =>
					[r.id, formatTime(r.at, offset), r.task === 1 ? "rotina" : "lembrete", r.every && `a cada ${r.every}`, r.text]
						.filter(Boolean)
						.join(" · ");
				return text(rows.map(line).join("\n"));
			},
		});

		const cancel = defineTool({
			name: "reminder_cancel",
			description: "Cancela um lembrete ou uma rotina pelo id (veja reminder_list), com todas as repetições.",
			parameters: obj({ id: int() }),
			execute: async (args) =>
				(await reminders.cancel(args.id)) ? text(`Lembrete ${args.id} cancelado.`) : text(`Não há lembrete pendente ${args.id}.`, true),
		});

		/** When each tool under way began. */
		const toolStarts = new Map<unknown, number>();
		const Persona = defineExtension({
			name: "bot",
			sections: [
				section(
					"persona",
					async () => {
						const names = (await chatlog.people()).map((p) => p.name).join(", ") || "ninguém ainda";
						return [
							`Você é ${await chatlog.botName()}, o assistente de um grupo de pessoas: ${names}. Vocês conversam num chat só, e todos leem tudo o que se diz nele.`,
							`Cada mensagem chega como "[Autor · hora] texto", e você responde a todas. Se chegaram várias desde a sua última resposta, responda numa só.`,
							"Responda só com o texto da resposta, sem esse prefixo, em português, curto como num chat. Trate cada pessoa pelo nome quando for preciso deixar claro com quem fala.",
							"Toda hora traz o deslocamento do fuso, como 2026-12-19T22:30-03:00 (Z é UTC). A hora de uma mensagem já está no relógio de quem a escreveu: é ela que define hoje, amanhã e agora para essa pessoa. Às ferramentas, passe sempre a hora com o mesmo deslocamento. Com as pessoas, fale na hora local de quem perguntou, sem mencionar fuso nem UTC.",
						].join("\n");
					},
					{ tag: false },
				),
			],
			hooks: [
				hook(ToolTask, {
					beforeTool: (_call, api) => {
						toolStarts.set(api.taskId, performance.now());
						return undefined;
					},
					afterTool: async (call, result, api) => {
						const start = toolStarts.get(api.taskId);
						toolStarts.delete(api.taskId);
						const took = start === undefined ? undefined : Math.round(performance.now() - start);
						await obs.tool(api.now(), call.name, result.isError === true, took);
						return undefined;
					},
				}),
				hook(GenerationTask, {
					afterResponse: (message) => obs.request("answer", message, thinkingLevel),
					afterRun: async (run, api, ctx) => {
						const entry = await api.entry(run.answer, ctx);
						const answer = answerText(entry?.model);
						if (answer === "") return undefined;
						return { tasks: [hookTask(DeliverAnswer, { entryId: String(run.answer), text: answer })] };
					},
				}),
			],
			tasks: [DeliverAnswer],
			tools: [remind, list, cancel],
		});

		const contextWindow = models.getModel(model.provider, model.modelId)?.contextWindow ?? DEFAULT_WINDOW;
		const sizes = contextSizes(contextWindow);
		const viewCap = options.viewCapBytes ?? sizes.viewCapBytes;
		const registry = createRegistry();
		registry.install(Persona);
		registry.install(createInstructionsExtension(instructions));
		registry.install(createMemoryExtension({ tree, compactor, viewCapBytes: viewCap, report, obs }));
		// Photos the bot sees, sent in the chat or read from the files, fit the model's limits.
		const images = options.files === undefined ? undefined : await createNodePiImages();
		const limits = imageLimits(models.getModel(model.provider, model.modelId));
		const picture =
			images &&
			(async (path: string, mime: string): Promise<ImageContent | undefined> => {
				const bytes = await readFile(path).catch(() => undefined);
				const prepared = bytes && (await images.prepare(bytes, mime, limits));
				return prepared && { type: "image", data: prepared.data, mimeType: prepared.mimeType };
			});
		if (options.files !== undefined) registry.install(createFilesExtension(options.files, images));
		const closeServices = await options.services?.install(registry, (error) => report("services", error));
		const attachments = options.chatFiles === undefined ? undefined : new Attachments(chatlog, options.chatFiles);
		const files = options.files === undefined ? undefined : filesEnv(options.files, options.filesUser, (text) => log(`files: ${text}`));

		const harness = await Harness.open(
			await SqliteStorage.open(db, { prefix: "pi_" }),
			{
				models,
				registry,
				identity: { attribution: null },
				env: files && (() => files.env),
				now: options.now,
				settings: () => ({
					compaction: {
						enabled: true,
						modelOverrides: {
							[`${model.provider}/${model.modelId}`]: {
								reserveTokens: contextWindow - sizes.limit,
								keepRecentTokens: sizes.keepRecent,
								backgroundTokens: BACKGROUND_TOKENS,
							},
						},
						...options.compaction,
					},
					retry: { maxRetries: 3 },
					// A failed run must not strand the messages queued behind it.
					afterFailedRun: "continue",
				}),
				onReport: (r: DurableReport) => report(`durable: ${r.kind}`, r.error),
			},
			CONTEXT,
		);
		const conversation = await harness.root(CONTEXT, { agent: { model, thinkingLevel } });
		// The conversation stores its model: bring it to the configured one after a change of settings.
		const agent = await conversation.agent(CONTEXT);
		if (agent.model?.provider !== model.provider || agent.model?.modelId !== model.modelId || agent.thinkingLevel !== thinkingLevel) {
			await conversation.configure({ model, thinkingLevel }, CONTEXT);
		}
		core = new Core({
			harness,
			conversation,
			tree,
			obs,
			instructions,
			chatlog,
			reminders,
			report,
			closeFiles: files?.close,
			closeServices,
			attachments,
			picture,
			idleMs: options.idleMs ?? IDLE_MS,
			now,
		});
		await core.#watchRuns();
		await obs.event(
			"start",
			`modelo ${model.modelId} (${thinkingLevel}), compactor ${options.compactorModel?.modelId ?? "-"}, compacta em ${sizes.start} (limite ${sizes.limit}), mantém ${sizes.keepRecent}, teto da view ${viewCap} bytes`,
		);
		return core;
	}

	/** Listeners hear every message the bot appends to the log (answers, reminders, failure notices). */
	onMessage(listener: (message: ChatMessage) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Whether the bot is working on an answer right now, retries and tools included. */
	get answering(): boolean {
		return this.#answering;
	}

	/** Listeners hear when the bot starts and stops working on an answer; it stops after the answer is delivered. */
	onAnswering(listener: (on: boolean) => void): () => void {
		this.#answeringListeners.add(listener);
		return () => this.#answeringListeners.delete(listener);
	}

	/** Follows the conversation's real run, so the signal is also right after a restart that resumes one. */
	async #watchRuns() {
		const watch = await this.harness.watchDoc(LiveDoc, this.conversation.id, CONTEXT);
		if (watch === undefined) throw new Error("the conversation has no live state");
		this.#answering = watch.value.run !== undefined;
		watch.start(async (call) => {
			const on = call.kind === "value" && !call.retired && call.value.run !== undefined;
			if (on === this.#answering) return;
			this.#answering = on;
			if (on) clearTimeout(this.#idle);
			else this.#compactAfter(this.#idleMs);
			this.#tell(this.#answeringListeners, on);
		});
	}

	/** Compacts once the chat has been quiet for this long. With nothing older than what stays whole, it does nothing. */
	#compactAfter(ms: number) {
		clearTimeout(this.#idle);
		if (this.#closing) return;
		this.#idle = setTimeout(() => {
			this.conversation.compact(undefined, CONTEXT).catch((error) => {
				if (!this.#closing) this.#report("idle compaction", error);
			});
		}, ms);
		this.#idle.unref();
	}

	#tell<T>(listeners: Set<(value: T) => void>, value: T) {
		for (const listener of listeners) {
			try {
				listener(value);
			} catch (error) {
				this.#report("listener failed", error);
			}
		}
	}

	/** A message of the bot in the chat. The id makes a repeat harmless. */
	async #say(id: string, text: string, ts: number): Promise<ChatMessage> {
		const { message } = await this.#chatlog.append({ id, author: BOT, text, ts });
		// Also when the message was already there: a crash may have come before the listeners heard of it.
		this.#tell(this.#listeners, message);
		return message;
	}

	/** A reminder that came due: in the chat, and in the transcript (so in the memory too) for the bot to know it. */
	async #remind(reminder: Reminder, now: number) {
		const { id, text, ts } = await this.#say(`lembrete:${reminder.id}:${reminder.at}`, `⏰ ${reminder.text}`, now);
		const data: ChatEntryData = { author: BOT, text, ts, messageId: id };
		const content = `[${await this.#chatlog.botName()} · ${formatTime(ts)}] (lembrete enviado por você) ${reminder.text}`;
		await this.conversation.submit(
			{ type: "write", requestId: id, entry: { kind: CHAT_ENTRY, data, model: [{ role: "user", content, timestamp: ts }] } },
			CONTEXT,
		);
	}

	/** A routine that came due: the bot gets its text as a request and answers in the chat, as it would a person. */
	async #routine(reminder: Reminder, now: number) {
		const id = `rotina:${reminder.id}:${reminder.at}`;
		const data: ChatEntryData = { author: BOT, text: reminder.text, ts: now, messageId: id };
		const content = `[${await this.#chatlog.botName()} · ${formatTime(now, reminder.utc_offset)}] (rotina ${reminder.id}, marcada por você) ${reminder.text}`;
		const submission = await this.conversation.submit(
			{ type: "input", content, entry: { kind: CHAT_ENTRY, data }, requestId: id, whenBusy: "steer" },
			CONTEXT,
		);
		void this.#settle(submission, { id, ts: now });
	}

	/** Tells the bot that someone changed name, so it knows the old one in what came before. Not in the chat. */
	async renamed(from: string, to: string, ts = Date.now()) {
		const id = `nome:${ts}:${to}`;
		const text = `${from} agora se chama ${to}.`;
		const data: ChatEntryData = { author: BOT, text, ts, messageId: id };
		const content = `[${await this.#chatlog.botName()} · ${formatTime(ts)}] (aviso do sistema) ${text}`;
		await this.conversation.submit(
			{ type: "write", requestId: id, entry: { kind: CHAT_ENTRY, data, model: [{ role: "user", content, timestamp: ts }] } },
			CONTEXT,
		);
	}

	/** Hands a person's message, already in the log, to the conversation. Safe to repeat. */
	async receive(message: ChatMessage): Promise<void> {
		// The model and the memory know people by the name they had when they wrote.
		const author = await this.#chatlog.authorName(message.author);
		// Each file as a line with where the chat keeps it; photos also as images, which the model sees at once.
		const attachments = this.attachments;
		const sent = attachments === undefined ? [] : message.files.map((f) => ({ ...f, at: attachments.path(f) }));
		const text = [message.text, ...sent.map((f) => `(anexo: ${f.at})`)].filter((line) => line !== "").join("\n");
		const data: ChatEntryData = { author, text, ts: message.ts, messageId: message.id };
		const line = `[${author} · ${formatTime(message.ts, message.utc_offset)}] ${text}`;
		const pictures = await Promise.all(
			sent.filter((f) => f.mime.startsWith("image/")).map((f) => this.#picture?.(f.at, f.mime).catch(() => undefined)),
		);
		const images = pictures.filter((p) => p !== undefined);
		const content = images.length === 0 ? line : [{ type: "text" as const, text: line }, ...images];
		const submission = await this.conversation.submit(
			{ type: "input", content, entry: { kind: CHAT_ENTRY, data }, requestId: message.id, whenBusy: "steer" },
			CONTEXT,
		);
		await this.#chatlog.markSubmitted(message.id);
		void this.#settle(submission, message);
	}

	/**
	 * Once the message settles, measures it, and tells the chat when it ended without an answer, so a model error or an
	 * expired login is not silence. Held in memory only: after a restart, a failed request says nothing (the log has it).
	 */
	async #settle(submission: Submission, message: { id: string; ts: number }) {
		try {
			const settled = await submission.wait(CONTEXT);
			await this.obs.answer(message, Date.now(), settled.status === "unanswered" ? (settled.reason ?? "unanswered") : settled.status);
			if (settled.status !== "unanswered" || settled.reason === "aborted" || settled.reason === "reset") return;
			const detail = JSON.stringify(settled.detail ?? "");
			this.#report(`run for ${message.id} ended without an answer: ${settled.reason}`, detail);
			// Messages that shared the failed run settle together: one notice for them.
			if (Date.now() - this.#lastNotice < 30_000) return;
			this.#lastNotice = Date.now();
			const why = /oauth|auth|login|credential|not configured|401|403/i.test(detail)
				? "o login do ChatGPT precisa ser refeito (bot login)"
				: settled.reason === "turn_limit"
					? "passei do limite de passos"
					: "o modelo falhou";
			await this.#say(`falha:${message.id}`, `Não consegui responder: ${why}.`, Date.now());
		} catch (error) {
			// Closing ends every wait; that is not a failure of the request.
			if (!this.#closing) this.#report(`settling ${message.id}`, error);
		}
	}

	/** At start: hand over what a crash left between the log and the core, continue unfinished work, and send reminders. */
	async recover(): Promise<void> {
		for (const message of await this.#chatlog.pendingSubmissions()) await this.receive(message);
		this.harness.resume();
		// The pause may have started before this process did.
		const last = await this.obs.lastAnswerRequest();
		if (!this.#answering && last !== undefined) this.#compactAfter(Math.max(0, last + this.#idleMs - this.#now()));
		this.#reminders.start();
	}

	async close(): Promise<void> {
		this.#closing = true;
		clearTimeout(this.#idle);
		this.#closeServices?.();
		await this.#reminders.close();
		this.obs.close();
		await this.harness.close(CONTEXT);
		await this.#closeFiles?.();
	}
}
