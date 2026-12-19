// The core: pi-durable over the shared SQLite file. Each chat is one conversation with its own memory; the first
// chat (DEFAULT_CHAT) is pi-durable's root conversation. The bot answers every message of every person.
//
// A specialized chat carries its own instructions (the conversation's `instructions`, rendered last in its prompt).
// A branch is a fork of another chat at one of its messages: it sees the parent's history and memory up to there,
// and goes on on its own.
//
// Path of a message: the gateway appends it to the chat log (`submitted = 0`), then `receive()` submits it to the
// chat's conversation with the message id as `requestId`, then marks it submitted. A crash between the two is
// repaired at start by `recover()`, and the `requestId` keeps the retry from submitting twice. A message that arrives
// while the bot is still answering joins that run (`steer`), so the bot answers what came in meanwhile in one go.
//
// Path of an answer: an `afterRun` hook asks for a `bot.deliver` task, which appends `bot:<entryId>` to the log
// (idempotent by id), tells the listeners (gateway, push), and ends. A crash in between reruns the phase.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	type Conversation,
	createRegistry,
	type Report as DurableReport,
	defineExtension,
	defineTask,
	defineTool,
	type EntryId,
	GenerationTask,
	Harness,
	type HarnessSettings,
	hook,
	hookTask,
	type ModelRef,
	type Submission,
	section,
	type TaskId,
	ToolTask,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { obj, str } from "@earendil-works/pi-schema";
import { BOT, type Chat, type ChatLog, type ChatMessage, DEFAULT_CHAT } from "./chatlog.ts";
import type { Db } from "./db.ts";
import { Compactor, type Report } from "./memory/compactor.ts";
import { createMemoryExtension } from "./memory/extension.ts";
import { CHAT_ENTRY, type ChatEntryData } from "./memory/items.ts";
import { MemoryTree } from "./memory/tree.ts";
import { Obs } from "./obs.ts";
import { formatTime, offsetAt, parseInstant } from "./time.ts";

type CoreOptions = {
	db: Db;
	chatlog: ChatLog;
	models: Models | (() => Models);
	model: ModelRef;
	/** The cheaper model of the memory's lines and summaries; without it, the memory cuts text instead. */
	compactorModel?: ModelRef;
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
	botName: string;
	/** Title of the first chat, created on first use. */
	defaultChatTitle?: string;
	/** Bytes the memory view may take. Default: half the compaction trigger (see `viewCapBytes`). */
	viewCapBytes?: number;
	/** Compaction over the defaults below, for tests. */
	compaction?: HarnessSettings["compaction"];
	now?: () => number;
	report?: Report;
	context?: Context;
};

/** Compaction: compact at 360K tokens (or 80% of a smaller window), keep 40K recent, start 30K early. */
const TRIGGER_TOKENS = 360_000;
const KEEP_RECENT_TOKENS = 40_000;
const BACKGROUND_TOKENS = 30_000;
/** The memory view takes half the tokens at which compaction triggers, whatever the model. */
const VIEW_SHARE = 0.5;
/** The view is measured in bytes; at 3 bytes a token the count errs high, since text runs 3 to 4 bytes a token. */
const BYTES_PER_TOKEN = 3;
const DEFAULT_WINDOW = 272_000;

/** Tokens at which compaction triggers, for a context window in tokens. */
export function triggerTokens(contextWindow: number): number {
	return Math.min(TRIGGER_TOKENS, Math.floor(contextWindow * 0.8));
}

/** The memory view's cap in bytes, for a compaction trigger in tokens. */
export function viewCapBytes(trigger: number): number {
	return Math.floor(trigger * VIEW_SHARE) * BYTES_PER_TOKEN;
}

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
type Deliver = (id: string, chat: string, text: string, ts: number, entryId?: string) => Promise<ChatMessage>;

/** pi-durable IDs are branded numbers; ours come back from SQL as text. */
const idFromText = <I>(text: string) => Number(text) as unknown as I;

export class Core {
	readonly harness: Harness;
	readonly chatlog: ChatLog;
	readonly tree: MemoryTree;
	readonly obs: Obs;
	readonly #options: CoreOptions;
	readonly #listeners = new Set<Listener>();
	readonly #chatListeners = new Set<() => void>();
	readonly #creating = new Map<string, Promise<Conversation>>();
	readonly #context: Context;
	#deliver!: Deliver;
	readonly #lastNotice = new Map<string, number>();
	#closing = false;

	private constructor(harness: Harness, tree: MemoryTree, obs: Obs, options: CoreOptions) {
		this.harness = harness;
		this.obs = obs;
		this.tree = tree;
		this.chatlog = options.chatlog;
		this.#options = options;
		this.#context = options.context ?? BACKGROUND_CONTEXT;
	}

	static async open(options: CoreOptions): Promise<Core> {
		const context = options.context ?? BACKGROUND_CONTEXT;
		const log: Report = options.report ?? ((message, error) => console.error(message, error ?? ""));
		const obs = new Obs(options.db, log);
		const report: Report = (message, error) => {
			log(message, error);
			void obs.event("error", `${message} ${error instanceof Error ? error.message : (error ?? "")}`.trim());
		};
		options = { ...options, report };
		const models = typeof options.models === "function" ? options.models : () => options.models as Models;
		const { chatlog, botName, db } = options;
		const now = options.now ?? Date.now;

		const tree = new MemoryTree(db);
		await tree.init();
		const compactor = new Compactor(models, options.compactorModel, report);
		await chatlog.addChat({ id: DEFAULT_CHAT, title: options.defaultChatTitle ?? "Geral" });

		// Set once the Harness is open; tools and tasks run only after that.
		let core: Core | undefined;
		const self = () => {
			if (core === undefined) throw new Error("core is not open yet");
			return core;
		};

		const deliver: Deliver = async (id, chat, text, ts, entryId) => {
			const { message } = await chatlog.append({ id, chat, entry_id: entryId ?? null, author: BOT, text, ts });
			// Also when the message was already there: a crash may have come before the listeners heard of it.
			self().#emit(message);
			return message;
		};
		const chatOf = (conversationId: unknown) => chatlog.chatByConversation(String(conversationId));
		const chatName = async (conversationId: unknown) => (await chatOf(conversationId))?.id ?? String(conversationId);

		const DeliverAnswer = defineTask<{ chat: string; entryId: string; text: string }, { phase: "deliver" }, null>({
			name: "bot.deliver",
			version: 1,
			initial: () => ({ phase: "deliver" }),
			phases: {
				deliver: async (task, runtime, ctx) => {
					const { chat, entryId, text } = task.input;
					await deliver(`bot:${entryId}`, chat, text, runtime.now(), entryId);
					await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
				},
			},
			abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
		});

		// Reminders are ours, built on pi-durable's durable tasks: the task sleeps (stored, survives restarts) until
		// the time, then posts the text in its chat.
		const Reminder = defineTask<{ chat: string; text: string; at: number }, { phase: "wait" } | { phase: "deliver" }, null>({
			name: "bot.reminder",
			version: 1,
			initial: () => ({ phase: "wait" }),
			phases: {
				wait: (task, runtime, ctx) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, ctx),
				deliver: async (task, runtime, ctx) => {
					const { chat, text } = task.input;
					const message = await deliver(`lembrete:${task.id}`, chat, `⏰ ${text}`, runtime.now());
					await obs.event("reminder", `atraso ${runtime.now() - task.input.at} ms`);
					const handle = await runtime.conversation(runtime.conversationId, ctx);
					const data: ChatEntryData = { author: BOT, text: message.text, ts: message.ts, messageId: message.id, chat };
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
										content: `[${botName} · ${formatTime(message.ts)}] (lembrete enviado por você) ${text}`,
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
			description: "Marca um lembrete: na hora, o bot manda o texto neste chat. Use quando alguém pedir para ser lembrado de algo.",
			parameters: obj({
				quando: str({
					description:
						"Data e hora com o deslocamento do fuso de quem pediu, como 2026-12-20T09:00-03:00, ou em UTC, como 2026-12-20T12:00Z",
				}),
				texto: str({ description: "O que lembrar, como será enviado, com o nome de quem pediu se for o caso" }),
			}),
			replay: "safe",
			execute: async (args, api, ctx) => {
				const at = parseInstant(args.quando);
				if (Number.isNaN(at)) return text("Data inválida; use data e hora com Z ou deslocamento, como 2026-12-20T09:00-03:00.", true);
				const chat = await chatOf(api.conversationId);
				if (chat === undefined) return text("Esta conversa não é de nenhum chat.", true);
				const zone = await chatlog.askerZone(chat.id);
				if (at <= api.now()) return text(`Esse horário já passou (agora são ${formatTime(api.now(), zone)}).`, true);
				const taskId = await api.createTask(
					Reminder,
					{ chat: chat.id, text: args.texto.trim(), at },
					{ ownership: { kind: "conversation" }, background: true, key: "lembrete" },
					ctx,
				);
				await db.run(
					"INSERT OR IGNORE INTO chat_reminders (task_id, chat, at, text, created_at) VALUES (?, ?, ?, ?, ?)",
					String(taskId),
					chat.id,
					at,
					args.texto.trim(),
					api.now(),
				);
				return text(`Lembrete ${String(taskId)} marcado para ${formatTime(at, zone)}.`);
			},
		});

		const reminders = defineTool({
			name: "lembretes",
			description: "Lista os lembretes pendentes deste chat, com o id de cada um.",
			parameters: obj({}),
			execute: async (_args, api) => {
				const chat = await chatOf(api.conversationId);
				const rows = await db.all<{ task_id: string; at: number; text: string }>(
					"SELECT task_id, at, text FROM chat_reminders WHERE chat = ? AND status = 'pending' ORDER BY at",
					chat?.id ?? "",
				);
				if (rows.length === 0) return text("Nenhum lembrete pendente.");
				const zone = chat === undefined ? null : await chatlog.askerZone(chat.id);
				return text(rows.map((r) => `${r.task_id} · ${formatTime(r.at, zone)} · ${r.text}`).join("\n"));
			},
		});

		const cancel = defineTool({
			name: "lembrete_cancelar",
			description: "Cancela um lembrete pendente deste chat pelo id (veja a ferramenta lembretes).",
			parameters: obj({ id: str() }),
			execute: async (args, api, ctx) => {
				const chat = await chatOf(api.conversationId);
				const row = await db.get<{ task_id: string }>(
					"SELECT task_id FROM chat_reminders WHERE task_id = ? AND chat = ? AND status = 'pending'",
					args.id.trim(),
					chat?.id ?? "",
				);
				if (row === undefined) return text(`Não há lembrete pendente ${args.id} neste chat.`, true);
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
					async (input) => {
						const chat = await chatOf(input.conversationId);
						const people = (await chatlog.people()).map((p) => {
							const offset = p.time_zone === null ? undefined : offsetAt(p.time_zone, now());
							return offset === undefined ? `${p.name} (fuso desconhecido)` : `${p.name} (${p.time_zone}, UTC${offset})`;
						});
						return [
							`Você é ${botName}, o assistente de um grupo de pessoas: ${people.join(", ") || "ninguém ainda"}. Todos leem tudo o que se diz em cada chat.`,
							chat ? `Este é o chat "${chat.title}".` : "",
							`Cada mensagem chega como "[Autor · hora] texto", e você responde a todas. Se chegaram várias desde a sua última resposta, responda numa só.`,
							"Responda só com o texto da resposta, sem esse prefixo, em português, curto como num chat. Trate cada pessoa pelo nome quando for preciso deixar claro com quem fala.",
							"Toda hora traz o deslocamento do fuso, como 2026-12-19T22:30-03:00 (Z é UTC). A hora de uma mensagem já está no fuso de quem a escreveu: é ela que define hoje, amanhã e agora para essa pessoa. Às ferramentas, passe sempre a hora com o mesmo deslocamento. Com as pessoas, fale na hora local de quem perguntou, sem mencionar fuso nem UTC. Se a mensagem vier com Z, o fuso da pessoa é desconhecido: pergunte, se fizer diferença.",
						]
							.filter(Boolean)
							.join("\n");
					},
					{ tag: false },
				),
			],
			hooks: [
				hook(ToolTask, {
					afterTool: async (call, result, api) => {
						await obs.tool(api.now(), await chatName(api.conversationId), call.name, result.isError === true);
						return undefined;
					},
				}),
				hook(GenerationTask, {
					afterResponse: async (message, api) =>
						obs.request(await chatName(api.conversationId), "answer", message, options.thinkingLevel ?? "medium"),
					afterRun: async (run, api, ctx) => {
						const chat = await chatOf(api.conversationId);
						if (chat === undefined) return undefined;
						const entry = await api.entry(run.answer, ctx);
						const answer = answerText(entry?.model);
						if (answer === "") return undefined;
						return { tasks: [hookTask(DeliverAnswer, { chat: chat.id, entryId: String(run.answer), text: answer })] };
					},
				}),
			],
			tasks: [DeliverAnswer, Reminder],
			tools: [remind, reminders, cancel],
		});

		const registry = createRegistry();
		registry.install(Persona);
		const contextWindow = () => models().getModel(options.model.provider, options.model.modelId)?.contextWindow ?? DEFAULT_WINDOW;
		const viewCap = options.viewCapBytes ?? viewCapBytes(triggerTokens(contextWindow()));
		registry.install(createMemoryExtension({ tree, compactor, viewCapBytes: viewCap, report, obs, chatOf: chatName }));

		const compactionFor = () => {
			const window = contextWindow();
			const trigger = triggerTokens(window);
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
		core = new Core(harness, tree, obs, options);
		core.#deliver = deliver;
		await core.#syncAgents();
		await obs.event(
			"start",
			`modelo ${options.model.modelId} (${options.thinkingLevel ?? "medium"}), compactor ${options.compactorModel?.modelId ?? "-"}, gatilho ${triggerTokens(contextWindow())}, teto da view ${viewCap} bytes`,
		);
		return core;
	}

	/** Listeners hear every message the bot appends to the log (answers, reminders, failure notices). */
	onMessage(listener: Listener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Listeners hear when chats are created, branched or changed. */
	onChats(listener: () => void): () => void {
		this.#chatListeners.add(listener);
		return () => this.#chatListeners.delete(listener);
	}

	#chatsChanged() {
		for (const listener of this.#chatListeners) {
			try {
				listener();
			} catch (error) {
				this.#report("chat listener failed", error);
			}
		}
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

	#report(message: string, error?: unknown) {
		(this.#options.report ?? console.error)(message, error ?? "");
	}

	/** What a chat's conversation runs with: the configured model, and the chat's own instructions. */
	#agent(chat: Pick<Chat, "instructions">) {
		return {
			model: this.#options.model,
			thinkingLevel: this.#options.thinkingLevel ?? "medium",
			instructions: chat.instructions,
		} as const;
	}

	/** The model is stored per conversation: bring every chat's to the configured one after a change of settings. */
	async #syncAgents() {
		for (const chat of await this.chatlog.chats()) {
			if (chat.conversation_id === null) continue;
			const conversation = await this.harness.conversation(idFromText<Conversation["id"]>(chat.conversation_id), this.#context);
			if (conversation === undefined) continue;
			const agent = await conversation.agent(this.#context);
			const want = this.#agent(chat);
			if (
				agent.model?.provider !== want.model.provider ||
				agent.model?.modelId !== want.model.modelId ||
				agent.thinkingLevel !== want.thinkingLevel ||
				(agent.instructions ?? null) !== want.instructions
			) {
				await conversation.configure(want, this.#context);
			}
		}
	}

	/** The chat's conversation, created on first use: the root for the first chat, an ownerless one for the others. */
	conversationFor(chatId: string = DEFAULT_CHAT): Promise<Conversation> {
		const pending = this.#creating.get(chatId);
		if (pending !== undefined) return pending;
		const work = (async () => {
			const chat = await this.chatlog.chat(chatId);
			if (chat === undefined) throw new Error(`unknown chat ${chatId}`);
			if (chat.conversation_id !== null) {
				const existing = await this.harness.conversation(idFromText<Conversation["id"]>(chat.conversation_id), this.#context);
				if (existing !== undefined) return existing;
			}
			if (chat.parent !== null) throw new Error(`branch ${chatId} has no conversation`);
			const agent = this.#agent(chat);
			const conversation =
				chat.id === DEFAULT_CHAT
					? await this.harness.root(this.#context, { agent })
					: await this.harness.createConversation({ ownership: { kind: "ownerless" }, agent }, this.#context);
			await this.chatlog.setConversation(chat.id, String(conversation.id));
			return conversation;
		})();
		this.#creating.set(chatId, work);
		return work.finally(() => this.#creating.delete(chatId));
	}

	async #existing(id: string): Promise<Chat> {
		const chat = await this.chatlog.chat(id);
		if (chat === undefined) throw new Error(`chat ${id} is gone`);
		return chat;
	}

	/** A new chat with its own conversation and memory; `instructions` make it a specialized one. */
	async createChat(chat: { id: string; title: string; instructions?: string }): Promise<Chat> {
		if ((await this.chatlog.chat(chat.id)) !== undefined) throw new Error(`chat ${chat.id} already exists`);
		await this.chatlog.addChat(chat);
		await this.conversationFor(chat.id);
		this.#chatsChanged();
		return this.#existing(chat.id);
	}

	/**
	 * A branch of chat `from`: a fork of its conversation at `atMessage` (default: its newest entry). The branch sees
	 * the history and the memory up to there, then goes on on its own; the parent does not see what the branch says.
	 */
	async branchChat(branch: { id: string; title: string; from: string; atMessage?: string; instructions?: string }): Promise<Chat> {
		if ((await this.chatlog.chat(branch.id)) !== undefined) throw new Error(`chat ${branch.id} already exists`);
		const parent = await this.chatlog.chat(branch.from);
		if (parent === undefined) throw new Error(`unknown chat ${branch.from}`);
		const source = await this.conversationFor(parent.id);
		const at = branch.atMessage === undefined ? await this.#newestEntry(source) : await this.#entryOf(source, branch.atMessage);
		if (at === undefined) throw new Error(`nothing to branch from in ${branch.from}`);
		await this.chatlog.addChat({
			id: branch.id,
			title: branch.title,
			instructions: branch.instructions ?? parent.instructions,
			parent: parent.id,
			parentMessage: branch.atMessage ?? null,
		});
		const chat = await this.#existing(branch.id);
		const fork = await source.fork(at, { ownership: { kind: "ownerless" }, agent: this.#agent(chat) }, this.#context);
		await this.tree.copyUntil(String(source.id), String(fork.id), Number(at));
		await this.chatlog.setConversation(chat.id, String(fork.id));
		this.#chatsChanged();
		return this.#existing(branch.id);
	}

	/** Changes what a specialized chat is about; applies from its next request. */
	async setInstructions(chatId: string, instructions: string | null): Promise<void> {
		await this.chatlog.setInstructions(chatId, instructions);
		const conversation = await this.conversationFor(chatId);
		await conversation.configure({ instructions }, this.#context);
		this.#chatsChanged();
	}

	async #newestEntry(conversation: Conversation): Promise<EntryId | undefined> {
		return (await conversation.entries({}, 1, undefined, this.#context)).items[0]?.id;
	}

	/** The entry of a message: stored once placed, otherwise found by its id in the transcript. */
	async #entryOf(conversation: Conversation, messageId: string): Promise<EntryId> {
		const message = await this.chatlog.message(messageId);
		if (message === undefined) throw new Error(`unknown message ${messageId}`);
		if (message.entry_id !== null) return idFromText<EntryId>(message.entry_id);
		let cursor: Parameters<Conversation["entries"]>[2];
		for (let pages = 0; pages < 50; pages++) {
			const page = await conversation.entries({}, 200, cursor, this.#context);
			const found = page.items.find((e) => e.kind === CHAT_ENTRY && (e.data as ChatEntryData | undefined)?.messageId === messageId);
			if (found !== undefined) {
				await this.chatlog.setEntry(messageId, String(found.id));
				return found.id;
			}
			if (page.next === undefined) break;
			cursor = page.next;
		}
		throw new Error(`message ${messageId} is not in the transcript of chat ${message.chat}`);
	}

	/** Hands a person's message, already in the log, to its chat's conversation. Safe to repeat. */
	async receive(message: ChatMessage): Promise<void> {
		if (message.author === BOT) return;
		const conversation = await this.conversationFor(message.chat);
		const data: ChatEntryData = {
			author: message.author,
			text: message.text,
			ts: message.ts,
			messageId: message.id,
			chat: message.chat,
		};
		const zone = await this.chatlog.zoneOf(message.author);
		const content = `[${message.author} · ${formatTime(message.ts, zone)}] ${message.text}`;
		const submission = await conversation.submit(
			{ type: "input", content, entry: { kind: CHAT_ENTRY, data }, requestId: message.id, whenBusy: "steer" },
			this.#context,
		);
		await this.chatlog.markSubmitted(message.id);
		void this.#settle(submission, message);
	}

	/**
	 * Once the message settles: remember its transcript entry (where a branch can start), and tell the chat when it
	 * ended without an answer, so a model error or an expired login is not silence. Held in memory only: after a
	 * restart, a failed request says nothing (the log has it), and `#entryOf` finds the entry by its id.
	 */
	async #settle(submission: Submission, message: ChatMessage) {
		try {
			const settled = await submission.wait(this.#context);
			if (settled.type === "input" && settled.entry !== undefined) await this.chatlog.setEntry(message.id, String(settled.entry));
			await this.obs.answer(message, Date.now(), settled.status === "unanswered" ? (settled.reason ?? "unanswered") : settled.status);
			if (settled.status !== "unanswered" || settled.reason === "aborted" || settled.reason === "reset") return;
			const detail = JSON.stringify(settled.detail ?? "");
			this.#report(`run for ${message.id} ended without an answer: ${settled.reason}`, detail);
			// Messages that shared the failed run settle together: one notice per chat for them.
			if (Date.now() - (this.#lastNotice.get(message.chat) ?? 0) < 30_000) return;
			this.#lastNotice.set(message.chat, Date.now());
			const why = /oauth|auth|login|credential|401|403/i.test(detail)
				? "o login do ChatGPT precisa ser refeito (bot login)"
				: settled.reason === "turn_limit"
					? "passei do limite de passos"
					: "o modelo falhou";
			await this.#deliver(`falha:${message.id}`, message.chat, `Não consegui responder: ${why}.`, Date.now());
		} catch (error) {
			// Closing ends every wait; that is not a failure of the request.
			if (!this.#closing) this.#report(`settling ${message.id}`, error);
		}
	}

	/** At start: hand over what a crash left between the log and the core, then continue unfinished work. */
	async recover(): Promise<void> {
		for (const message of await this.chatlog.pendingSubmissions()) await this.receive(message);
		this.harness.resume();
	}

	async close(): Promise<void> {
		this.#closing = true;
		this.obs.close();
		await this.harness.close(this.#context);
	}
}
