// One SQLite file, one connection: pi-durable's tables under the "pi_" prefix, ours under "chat_", "mem_" and "obs_".
// pi-durable and the host share the adapter's queue, so there is a single writer (see "Um escritor só" in the architecture skill).
import { type NodeSqliteDatabase, openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

export type Db = NodeSqliteDatabase;
/** The database or a transaction on it. */
export type Sql = Parameters<Parameters<Db["transaction"]>[0]>[0];

const SCHEMA = `
-- A person keeps the id; the name is what the app shows, and the person changes it.
CREATE TABLE IF NOT EXISTS chat_people (
	id INTEGER PRIMARY KEY,
	name TEXT NOT NULL UNIQUE COLLATE NOCASE,
	created_at INTEGER NOT NULL
);
-- The name the group gave the bot, in one row; none until someone does.
CREATE TABLE IF NOT EXISTS chat_bot (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	name TEXT NOT NULL COLLATE NOCASE
);
CREATE TABLE IF NOT EXISTS chat_devices (
	id TEXT PRIMARY KEY,
	person INTEGER NOT NULL REFERENCES chat_people(id),
	public_key BLOB NOT NULL UNIQUE,
	fcm_token TEXT,
	acked_seq INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	last_seen_at INTEGER,
	revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS chat_pairing_codes (
	code_hash TEXT PRIMARY KEY,
	person INTEGER,              -- null: the device brings a new person, named in the app
	expires_at INTEGER NOT NULL,
	used_at INTEGER
);
-- The chat log: what the devices see. seq is the delivery order.
CREATE TABLE IF NOT EXISTS chat_messages (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	id TEXT NOT NULL UNIQUE,
	author TEXT NOT NULL,        -- a person's id, or 'bot'
	text TEXT NOT NULL,
	ts INTEGER NOT NULL,
	submitted INTEGER NOT NULL DEFAULT 0,
	utc_offset INTEGER           -- minutes, on the clock of the person who wrote it
);
-- Files sent in the chat (attachments.ts). An upload until a message carries it.
CREATE TABLE IF NOT EXISTS chat_files (
	id TEXT PRIMARY KEY,         -- from the app
	person INTEGER NOT NULL REFERENCES chat_people(id),
	name TEXT NOT NULL,
	mime TEXT NOT NULL,
	size INTEGER NOT NULL,
	message TEXT,                -- the id of the message that carries it
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_files_message ON chat_files (message);
-- Reminders and routines (reminders.ts). key: the request that set it, so a repeated one sets nothing new. at: the
-- next time. task: 1 when the bot does what the text asks (a routine). every: ISO 8601 duration of a repeat, counted
-- from first_at on the clock of utc_offset minutes.
CREATE TABLE IF NOT EXISTS chat_reminders (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	key TEXT NOT NULL UNIQUE,
	at INTEGER NOT NULL,
	text TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'pending',
	created_at INTEGER NOT NULL,
	task INTEGER NOT NULL DEFAULT 0,
	every TEXT,
	first_at INTEGER,
	utc_offset INTEGER
);
CREATE INDEX IF NOT EXISTS chat_reminders_pending ON chat_reminders(at) WHERE status = 'pending';
-- The group's instructions to the bot: the last row is the current text, the others its history.
CREATE TABLE IF NOT EXISTS chat_instructions (
	id INTEGER PRIMARY KEY,
	text TEXT NOT NULL,
	person TEXT NOT NULL,        -- a person's id, or 'bot'
	ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_messages_pending ON chat_messages(submitted) WHERE submitted = 0;
-- Measurements (obs.ts). Times in ms; tokens as the provider counts them; input excludes the cached part.
CREATE TABLE IF NOT EXISTS obs_requests (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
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
CREATE TABLE IF NOT EXISTS obs_compactions (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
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
	name TEXT NOT NULL,
	failed INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS obs_answers (
	id INTEGER PRIMARY KEY,
	ts INTEGER NOT NULL,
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
	// People were once keyed by name. That was before any real use, so those people, devices and codes just go.
	if (await db.get("SELECT 1 FROM pragma_table_info('chat_people') WHERE name = 'name' AND pk = 1")) {
		await db.exec("DROP TABLE chat_devices; DROP TABLE chat_pairing_codes; DROP TABLE chat_people;");
	}
	// The files once had a copy in the Dropbox, at `path`; that was before any file was sent.
	if (await db.get("SELECT 1 FROM pragma_table_info('chat_files') WHERE name = 'path'")) await db.exec("DROP TABLE chat_files");
	// Reminders before routines: neither tasks nor repeats.
	if (await db.get("SELECT 1 FROM sqlite_master WHERE name = 'chat_reminders'")) {
		if ((await db.get("SELECT 1 FROM pragma_table_info('chat_reminders') WHERE name = 'task'")) === undefined) {
			await db.exec(
				"ALTER TABLE chat_reminders ADD COLUMN task INTEGER NOT NULL DEFAULT 0; ALTER TABLE chat_reminders ADD COLUMN every TEXT; ALTER TABLE chat_reminders ADD COLUMN first_at INTEGER; ALTER TABLE chat_reminders ADD COLUMN utc_offset INTEGER;",
			);
		}
	}
	await db.exec(SCHEMA);
	// From the short time when notes were apart from the instructions.
	await db.exec("DROP TABLE IF EXISTS chat_notes");
	return db;
}
