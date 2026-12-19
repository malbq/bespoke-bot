import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { ChatLog } from "../src/chatlog.ts";
import { openDb } from "../src/db.ts";

it("upgrades a database with several chats to the one chat, keeping the log", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bot-db-"));
	const path = join(dir, "old.sqlite");
	const old = new DatabaseSync(path);
	old.exec(`
		CREATE TABLE chat_chats (id TEXT PRIMARY KEY, title TEXT NOT NULL);
		CREATE TABLE chat_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, chat TEXT NOT NULL REFERENCES chat_chats(id),
			entry_id TEXT, author TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL, submitted INTEGER NOT NULL DEFAULT 0, utc_offset INTEGER);
		CREATE INDEX chat_messages_pending ON chat_messages(submitted) WHERE submitted = 0;
		CREATE TABLE chat_reminders (task_id TEXT PRIMARY KEY, chat TEXT NOT NULL REFERENCES chat_chats(id));
		CREATE TABLE obs_requests (id INTEGER PRIMARY KEY, ts INTEGER, chat TEXT NOT NULL, purpose TEXT);
		CREATE INDEX obs_requests_chat ON obs_requests(chat, purpose, ts);
		CREATE TABLE obs_compactions (id INTEGER PRIMARY KEY, chat TEXT NOT NULL);
		CREATE TABLE obs_tools (id INTEGER PRIMARY KEY, chat TEXT NOT NULL);
		CREATE TABLE obs_answers (id INTEGER PRIMARY KEY, chat TEXT NOT NULL);
		INSERT INTO chat_chats VALUES ('geral', 'Geral');
		INSERT INTO chat_messages (seq, id, chat, author, text, ts, submitted, utc_offset) VALUES (7, 'm1', 'geral', 'ana', 'oi', 1, 1, -180);`);
	old.close();
	for (let i = 0; i < 2; i++) {
		const db = await openDb(path);
		const chatlog = new ChatLog(db);
		const { seq, text, submitted, utc_offset } = (await chatlog.message("m1"))!;
		assert.deepEqual([seq, text, submitted, utc_offset], [7, "oi", 1, -180]);
		assert.deepEqual(await db.all("SELECT name FROM sqlite_master WHERE sql LIKE '% chat TEXT%' OR name = 'chat_chats'"), []);
		if (i === 1) assert.equal((await chatlog.append({ id: "m2", author: "ana", text: "de novo", ts: 2 })).message.seq, 8);
		await db.close();
	}
	await rm(dir, { recursive: true, force: true });
});
