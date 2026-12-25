// What the tests share: a bot over pi-ai's faux provider, in a temporary folder, with no network and no account. What a
// test opens is closed when it ends, also when it fails, and an error the bot reported and nobody expected fails it.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxProviderHandle, type FauxResponseStep, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { BOT, ChatLog, type ChatMessage } from "../src/chatlog.ts";
import { Core } from "../src/core.ts";
import { type Db, openDb } from "../src/db.ts";

const endings = new WeakMap<TestContext, (() => unknown)[]>();
/** Runs `close` when the test ends, the last one asked first. */
export function atEnd(t: TestContext, close: () => unknown) {
	let list = endings.get(t);
	if (list === undefined) {
		const all: (() => unknown)[] = [];
		list = all;
		endings.set(t, all);
		t.after(async () => {
			// All of them, also after one that fails: it may be a check, and the others close and delete things.
			const failed: unknown[] = [];
			for (const each of all.reverse()) {
				try {
					await each();
				} catch (error) {
					failed.push(error);
				}
			}
			if (failed.length > 0) throw failed[0];
		});
	}
	list.push(close);
}

export async function tempDir(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "bot-test-"));
	atEnd(t, () => rm(dir, { recursive: true, force: true }));
	return dir;
}

/** Waits for what has no event to wait for: until `check` gives something other than undefined or false. */
export async function until<T>(check: () => Promise<T | undefined | false> | T | undefined | false, what = "a condition"): Promise<T> {
	const end = Date.now() + 10_000;
	for (;;) {
		const value = await check();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** A clock that moves only when told, so no test waits for the real one. */
export function stoppedClock(start = Date.UTC(2026, 11, 20, 12)) {
	let ms = start;
	return {
		now: () => ms,
		advance: (by: number) => {
			ms += by;
		},
	};
}

/** The errors reported in a test. The ones it expects it takes out with `take`; any other fails it at the end. */
export function reports(t: TestContext) {
	const seen: string[] = [];
	atEnd(t, () => assert.deepEqual(seen, [], "errors the test did not expect"));
	return {
		report: (message: string, error?: unknown) =>
			void seen.push(`${message} ${error instanceof Error ? error.message : (error ?? "")}`.trim()),
		take: () => seen.splice(0),
	};
}

const textOf = (content: unknown) =>
	typeof content === "string" ? content : (content as { text?: string }[]).map((b) => b.text ?? "").join("");

/** What the tools answered to the calls the model made last. */
export function toolResults(context: Context) {
	const calls = context.messages.findLastIndex((m) => m.role === "assistant");
	return context.messages.slice(calls).flatMap((m) => (m.role === "toolResult" ? [{ text: textOf(m.content), isError: m.isError }] : []));
}

/** An answer of the model that also keeps the request it answers, as JSON. */
export function recording(into: string[], ...answer: Parameters<typeof fauxAssistantMessage>): FauxResponseStep {
	return (context: Context) => {
		into.push(JSON.stringify(context));
		return fauxAssistantMessage(...answer);
	};
}

type CoreOptions = Parameters<typeof Core.open>[0];
type RigOptions = Omit<Partial<CoreOptions>, "db" | "chatlog" | "models" | "model" | "report" | "compactorModel"> & {
	/** The file of a rig that closed, to open it again. */
	path?: string;
	/** Tokens a compaction keeps whole; without it, production's. */
	keepRecentTokens?: number;
	/** The memory's lines and summaries come from the model too, instead of cut texts. */
	compactor?: boolean;
};

export type Rig = {
	db: Db;
	path: string;
	chatlog: ChatLog;
	core: Core;
	faux: FauxProviderHandle;
	/** What the listeners heard. */
	seen: ChatMessage[];
	errors: ReturnType<typeof reports>;
	/** A message in the log, from the person with this name, who joins if new. */
	write: (name: string, text: string) => Promise<ChatMessage>;
	/** The same, handed to the bot. */
	say: (name: string, text: string) => Promise<void>;
	/** The same, and the bot finished with it. */
	ask: (name: string, text: string) => Promise<void>;
	idle: () => Promise<void>;
	compact: () => Promise<void>;
	/** The texts of the bot in the chat. */
	answers: () => Promise<string[]>;
	/** Ends it now, as a stop of the service does. */
	close: () => Promise<void>;
};

let ids = 0;
export async function rig(t: TestContext, { path, keepRecentTokens, compactor, ...options }: RigOptions = {}): Promise<Rig> {
	path ??= join(await tempDir(t), "bot.sqlite");
	const errors = reports(t);
	const db = await openDb(path);
	const chatlog = new ChatLog(db);
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 500_000 }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
	const core = await Core.open({
		db,
		chatlog,
		models,
		model,
		compactorModel: compactor ? model : undefined,
		compaction:
			keepRecentTokens === undefined ? undefined : { modelOverrides: { [`${model.provider}/${model.modelId}`]: { keepRecentTokens } } },
		report: errors.report,
		...options,
	});
	let closing: Promise<void> | undefined;
	const close = () => {
		closing ??= core.close();
		return closing;
	};
	atEnd(t, close);
	const seen: ChatMessage[] = [];
	core.onMessage((m) => seen.push(m));

	const idle = () => core.harness.waitForIdle(BG);
	const write = async (name: string, text: string) => {
		const author = String(((await chatlog.person(name)) ?? (await chatlog.addPerson(name)))?.id);
		return (await chatlog.append({ id: `m${++ids}`, author, text, ts: (options.now ?? Date.now)() })).message;
	};
	const say = async (name: string, text: string) => core.receive(await write(name, text));
	return {
		...{ db, path, chatlog, core, faux, seen, errors, write, say, idle, close },
		ask: async (name, text) => {
			await say(name, text);
			await idle();
		},
		compact: async () => {
			await core.harness.waitForTask(await core.conversation.compact(undefined, BG), BG);
			await idle();
		},
		answers: async () =>
			(await db.all<{ text: string }>("SELECT text FROM chat_messages WHERE author = ? ORDER BY seq", BOT)).map((m) => m.text),
	};
}
