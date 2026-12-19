// One SQLite file, one connection: pi-durable's tables under the "pi_" prefix, ours under "chat_" and "mem_".
// pi-durable and the host share the adapter's queue, so there is a single writer (see "Um escritor só" in the architecture skill).
import { openNodeSqliteDatabase, type NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

export type Db = NodeSqliteDatabase;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_people (
	name TEXT PRIMARY KEY,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_devices (
	id TEXT PRIMARY KEY,
	person TEXT NOT NULL REFERENCES chat_people(name),
	label TEXT NOT NULL,
	public_key BLOB NOT NULL UNIQUE,
	fcm_token TEXT,
	acked_seq INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	last_seen_at INTEGER,
	revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS chat_pairing_codes (
	code_hash TEXT PRIMARY KEY,
	person TEXT NOT NULL,
	expires_at INTEGER NOT NULL,
	used_at INTEGER
);
-- Chats. Each is one pi-durable conversation with its own memory; the first one is the root conversation.
-- A specialized chat has its own instructions; a branch is a fork of another chat at one of its messages.
CREATE TABLE IF NOT EXISTS chat_chats (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	instructions TEXT,
	conversation_id TEXT UNIQUE,
	parent TEXT REFERENCES chat_chats(id),
	parent_message TEXT,
	created_at INTEGER NOT NULL,
	archived_at INTEGER
);
-- The chat log: what the devices see. seq is the delivery order across every chat.
-- entry_id: the message's entry in the conversation's transcript, once placed (where a branch can start).
CREATE TABLE IF NOT EXISTS chat_messages (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	id TEXT NOT NULL UNIQUE,
	chat TEXT NOT NULL REFERENCES chat_chats(id),
	entry_id TEXT,
	author TEXT NOT NULL,
	text TEXT NOT NULL,
	ts INTEGER NOT NULL,
	submitted INTEGER NOT NULL DEFAULT 0
);
-- Reminders the bot set; the durable task (pi-durable) is the source, this table lists and cancels them.
CREATE TABLE IF NOT EXISTS chat_reminders (
	task_id TEXT PRIMARY KEY,
	chat TEXT NOT NULL REFERENCES chat_chats(id),
	at INTEGER NOT NULL,
	text TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'pending',
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_messages_pending ON chat_messages(submitted) WHERE submitted = 0;
`;

export async function openDb(path: string): Promise<Db> {
	const db = await openNodeSqliteDatabase(path);
	await db.exec(SCHEMA);
	return db;
}
