// One SQLite file, one connection: pi-durable's tables under the "pi_" prefix, ours under "chat_", "mem_" and "obs_".
// pi-durable and the host share the adapter's queue, so there is a single writer (see "Um escritor só" in the architecture skill).
import { type NodeSqliteDatabase, openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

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
	submitted INTEGER NOT NULL DEFAULT 0,
	utc_offset INTEGER           -- minutes, on the clock of the person who wrote it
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
-- Measurements (obs.ts). Times in ms; tokens as the provider counts them; input excludes the cached part.
CREATE TABLE IF NOT EXISTS obs_requests (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
	chat TEXT NOT NULL,
	purpose TEXT NOT NULL,
	model TEXT NOT NULL,
	thinking TEXT,
	input INTEGER NOT NULL,
	cache_read INTEGER NOT NULL,
	cache_write INTEGER NOT NULL,
	output INTEGER NOT NULL,
	reasoning INTEGER,
	cost REAL NOT NULL,
	duration_ms REAL,
	stop TEXT NOT NULL,
	tools INTEGER NOT NULL,
	error TEXT
);
CREATE INDEX IF NOT EXISTS obs_requests_ts ON obs_requests(ts);
CREATE INDEX IF NOT EXISTS obs_requests_chat ON obs_requests(chat, purpose, ts);
CREATE TABLE IF NOT EXISTS obs_compactions (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
	chat TEXT NOT NULL,
	reason TEXT NOT NULL,
	blocking INTEGER NOT NULL,
	outcome TEXT NOT NULL,
	duration_ms INTEGER NOT NULL,
	context_tokens INTEGER,
	entries INTEGER NOT NULL,
	lines INTEGER NOT NULL,
	condensed INTEGER NOT NULL,
	merges INTEGER NOT NULL,
	fallbacks INTEGER NOT NULL,
	view_bytes_before INTEGER NOT NULL,
	view_bytes_after INTEGER NOT NULL,
	view_cap_bytes INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS obs_tools (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
	chat TEXT NOT NULL,
	name TEXT NOT NULL,
	failed INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS obs_answers (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
	chat TEXT NOT NULL,
	message TEXT NOT NULL,
	wait_ms INTEGER NOT NULL,
	outcome TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS obs_events (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
	kind TEXT NOT NULL,
	detail TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS obs_limits (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
	plan TEXT,
	short_percent REAL NOT NULL,
	short_minutes INTEGER NOT NULL,
	short_reset_at INTEGER NOT NULL,
	long_percent REAL NOT NULL,
	long_minutes INTEGER NOT NULL,
	long_reset_at INTEGER NOT NULL
);
`;

export async function openDb(path: string): Promise<Db> {
	const db = await openNodeSqliteDatabase(path);
	await db.exec(SCHEMA);
	// Databases from before these changes.
	const has = async (table: string, column: string) =>
		(await db.all<{ name: string }>(`PRAGMA table_info(${table})`)).some((c) => c.name === column);
	if (!(await has("chat_messages", "utc_offset"))) await db.exec("ALTER TABLE chat_messages ADD COLUMN utc_offset INTEGER");
	if (await has("chat_devices", "time_zone")) await db.exec("ALTER TABLE chat_devices DROP COLUMN time_zone");
	return db;
}
