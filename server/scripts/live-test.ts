// The core with the real model on a temporary database: one message in, one answer out, and what was measured. See deploy/live-test.sh.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { BOT, ChatLog, type ChatMessage, DEFAULT_CHAT } from "../src/chatlog.ts";
import { loadConfig } from "../src/config.ts";
import { Core } from "../src/core.ts";
import { openDb } from "../src/db.ts";
import { subscriptionModels } from "../src/models.ts";
import { stats } from "../src/stats.ts";

const text = process.argv.slice(2).join(" ") || "Responda só com a palavra: funcionando";
const config = loadConfig();
const dir = await mkdtemp(join(tmpdir(), "bot-live-"));
const db = await openDb(join(dir, "bot.sqlite"));
const chatlog = new ChatLog(db);
let core: Core | undefined;
const models = subscriptionModels(config.credentialsPath, (limits) => void core?.obs.limits(limits));
core = await Core.open({
	db,
	chatlog,
	models,
	model: config.model,
	compactorModel: config.compactorModel,
	thinkingLevel: config.thinkingLevel,
	botName: config.botName,
	timeZone: config.timeZone,
	report: (message, error) => console.error(message, error ?? ""),
});
try {
	const started = Date.now();
	const answer = new Promise<ChatMessage>((resolve, reject) => {
		core.onMessage((message) => {
			if (message.author === BOT) resolve(message);
		});
		setTimeout(() => reject(new Error("no answer in 120 s")), 120_000).unref();
	});
	const { message } = await chatlog.append({ id: "live-test", chat: DEFAULT_CHAT, entry_id: null, author: "teste", text, ts: started });
	await core.receive(message);
	const reply = await answer;
	console.log(`${config.model.modelId}, ${((Date.now() - started) / 1000).toFixed(1)} s: ${reply.text}`);
	await core.harness.waitForIdle(BACKGROUND_CONTEXT);
	console.log(`\n${await stats(db, 1, config.timeZone)}`);
	if (reply.id.startsWith("falha:")) process.exitCode = 1;
} finally {
	await core.close();
	await rm(dir, { recursive: true, force: true });
}
