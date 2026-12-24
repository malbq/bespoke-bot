// The chat's log, its people and their devices. Only the gateway, the core and the CLI write here.
import { createHash, randomInt, randomUUID } from "node:crypto";
import type { Db, Sql } from "./db.ts";

export const BOT = "bot";

/** The id stays; the name is what the person chose in the app, and can change. */
type Person = { id: number; name: string };

/** A file in the chat: an upload while `message` is null. */
export type ChatFile = {
	id: string;
	person: number;
	name: string;
	mime: string;
	size: number;
	message: string | null;
};

export type ChatMessage = {
	seq: number;
	id: string;
	text: string;
	ts: number;
	/** A person's id, or `bot`. */
	author: string;
	/** Minutes from UTC on the clock of who wrote it; null for the bot. */
	utc_offset: number | null;
	submitted: number;
	/** What the message carries, in order. */
	files: ChatFile[];
};
export type Device = {
	id: string;
	person: number;
	public_key: Uint8Array;
	fcm_token: string | null;
	acked_seq: number;
	revoked_at: number | null;
};

/** A name as the app shows it: spaces collapsed, 1 to 32 characters, no control characters. */
function cleanName(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const name = value.replace(/\s+/gu, " ").trim();
	if ([...name].length > 32 || name === "" || /\p{C}/u.test(name)) return undefined;
	return name;
}

const hashCode = (code: string) => createHash("sha256").update(code.replace(/\D/g, "")).digest("hex");

export class ChatLog {
	readonly db: Db;
	constructor(db: Db) {
		this.db = db;
	}

	/** Names are unique, ignoring case, so the bot can tell who said what; a taken or invalid one is undefined. */
	async addPerson(name: string, db: Sql = this.db): Promise<Person | undefined> {
		const clean = cleanName(name);
		if (clean === undefined || (await this.#taken(db, clean))) return undefined;
		await db.run("INSERT INTO chat_people (name, created_at) VALUES (?, ?)", clean, Date.now());
		return db.get<Person>("SELECT id, name FROM chat_people WHERE name = ?", clean);
	}
	/** False when the name is invalid or someone else has it. */
	async rename(id: number, name: string, db: Sql = this.db) {
		const clean = cleanName(name);
		if (clean === undefined || (await this.#taken(db, clean, id))) return false;
		return (await db.runCounted("UPDATE chat_people SET name = ? WHERE id = ?", clean, id)) > 0;
	}
	async #taken(db: Sql, name: string, except?: number) {
		// "bot" is how the memory calls the bot, whatever its name.
		if (name.toLowerCase() === BOT || (await db.get("SELECT 1 FROM chat_bot WHERE name = ?", name)) !== undefined) return true;
		return (await db.get("SELECT 1 FROM chat_people WHERE name = ? AND id IS NOT ?", name, except ?? null)) !== undefined;
	}
	/** The bot's name, one for the whole group. */
	async botName() {
		return (await this.db.get<{ name: string }>("SELECT name FROM chat_bot"))?.name ?? "Bot";
	}
	/** False when the name is invalid or a person's. */
	async renameBot(name: string) {
		const clean = cleanName(name);
		if (clean === undefined || (await this.person(clean)) !== undefined) return false;
		await this.db.run("INSERT INTO chat_bot (id, name) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name", clean);
		return true;
	}
	people() {
		return this.db.all<Person>("SELECT id, name FROM chat_people ORDER BY id");
	}
	/** A person by id, or by name ignoring case. */
	person(which: number | string) {
		return typeof which === "number"
			? this.db.get<Person>("SELECT id, name FROM chat_people WHERE id = ?", which)
			: this.db.get<Person>("SELECT id, name FROM chat_people WHERE name = ?", which);
	}
	/** The name a message's author has now: the bot's, a person's, or the id if the person is gone. */
	async authorName(author: string) {
		if (author === BOT) return this.botName();
		return (await this.person(Number(author)))?.name ?? author;
	}

	/** The UTC offset of the last message from a person: the clock of whoever is asking. */
	async askerOffset(): Promise<number | null> {
		const last = await this.db.get<{ utc_offset: number | null }>(
			"SELECT utc_offset FROM chat_messages WHERE author != ? ORDER BY seq DESC LIMIT 1",
			BOT,
		);
		return last?.utc_offset ?? null;
	}

	/** A one-time code of 8 digits, valid for `ttlMs`, for a new device of `person`, or without one for someone new,
	 * named in the app. Only its hash is stored. */
	async createPairingCode(person?: number, ttlMs = 10 * 60_000) {
		const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
		await this.db.run(
			"INSERT INTO chat_pairing_codes (code_hash, person, expires_at) VALUES (?, ?, ?)",
			hashCode(code),
			person ?? null,
			Date.now() + ttlMs,
		);
		return `${code.slice(0, 4)}-${code.slice(4)}`;
	}

	/** Uses the code and registers the device in one transaction. `name`: the one typed in the app; it names the new
	 * person, or renames the one the code is for. Nothing is written on an error: `bad_code` (wrong, used or expired)
	 * or `name` (invalid or someone else's). */
	async pairDevice(code: string, publicKey: Uint8Array, name: string | undefined): Promise<Device | "bad_code" | "name"> {
		return this.db.transaction(async (tx) => {
			const row = await tx.get<{ person: number | null; expires_at: number; used_at: number | null }>(
				"SELECT person, expires_at, used_at FROM chat_pairing_codes WHERE code_hash = ?",
				hashCode(code),
			);
			if (row === undefined || row.used_at !== null || row.expires_at < Date.now()) return "bad_code";
			let person = row.person;
			if (person === null) {
				const added = name === undefined ? undefined : await this.addPerson(name, tx);
				if (added === undefined) return "name";
				person = added.id;
			} else if (name !== undefined && !(await this.rename(person, name, tx))) return "name";
			await tx.run("UPDATE chat_pairing_codes SET used_at = ? WHERE code_hash = ?", Date.now(), hashCode(code));
			const existing = await tx.get<Device>("SELECT * FROM chat_devices WHERE public_key = ?", publicKey);
			if (existing !== undefined) {
				// Re-pairing a revoked key gives it back to the person the new code is for.
				await tx.run("UPDATE chat_devices SET person = ?, revoked_at = NULL WHERE id = ?", person, existing.id);
				return { ...existing, person, revoked_at: null };
			}
			const device = { id: randomUUID(), person, public_key: publicKey, fcm_token: null, acked_seq: 0, revoked_at: null };
			await tx.run(
				"INSERT INTO chat_devices (id, person, public_key, created_at) VALUES (?, ?, ?, ?)",
				device.id,
				person,
				publicKey,
				Date.now(),
			);
			return device;
		});
	}
	deviceByKey(publicKey: Uint8Array) {
		return this.db.get<Device>("SELECT * FROM chat_devices WHERE public_key = ? AND revoked_at IS NULL", publicKey);
	}
	devices() {
		return this.db.all<Device & { created_at: number; last_seen_at: number | null }>("SELECT * FROM chat_devices ORDER BY created_at");
	}
	async revokeDevice(id: string) {
		return (await this.db.runCounted("UPDATE chat_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", Date.now(), id)) > 0;
	}
	async touchDevice(id: string) {
		await this.db.run("UPDATE chat_devices SET last_seen_at = ? WHERE id = ?", Date.now(), id);
	}
	async setFcmToken(id: string, token: string | null) {
		await this.db.run("UPDATE chat_devices SET fcm_token = ? WHERE id = ?", token, id);
	}
	/** Forgets a token FCM says is gone, unless the app has sent another meanwhile. */
	async dropFcmToken(id: string, token: string) {
		await this.db.run("UPDATE chat_devices SET fcm_token = NULL WHERE id = ? AND fcm_token = ?", id, token);
	}
	/** The device stored everything up to `seq`. What it never confirms goes out by push. */
	async ack(deviceId: string, seq: number) {
		await this.db.run("UPDATE chat_devices SET acked_seq = MAX(acked_seq, ?) WHERE id = ?", seq, deviceId);
	}

	file(id: string) {
		return this.db.get<ChatFile>("SELECT id, person, name, mime, size, message FROM chat_files WHERE id = ?", id);
	}
	async addFile(file: Pick<ChatFile, "id" | "person" | "name" | "mime" | "size">): Promise<ChatFile> {
		await this.db.run(
			"INSERT INTO chat_files (id, person, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			file.id,
			file.person,
			file.name,
			file.mime,
			file.size,
			Date.now(),
		);
		return { ...file, message: null };
	}
	/** Uploads of a person that no message carries yet. */
	async pendingFiles(person: number) {
		return (await this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM chat_files WHERE person = ? AND message IS NULL", person))?.n ?? 0;
	}
	/** The messages with their files. */
	/** One message with its files. */
	async #withFile(row: Omit<ChatMessage, "files">, db: Sql = this.db): Promise<ChatMessage> {
		const files = await db.all<ChatFile>(
			"SELECT id, person, name, mime, size, message FROM chat_files WHERE message = ? ORDER BY rowid",
			row.id,
		);
		return { ...row, files };
	}
	async #withFiles(rows: Omit<ChatMessage, "files">[], db: Sql = this.db): Promise<ChatMessage[]> {
		if (rows.length === 0) return [];
		const files = await db.all<ChatFile>(
			`SELECT id, person, name, mime, size, message FROM chat_files WHERE message IN (${rows.map(() => "?").join(", ")}) ORDER BY rowid`,
			...rows.map((r) => r.id),
		);
		return rows.map((r) => ({ ...r, files: files.filter((f) => f.message === r.id) }));
	}

	/**
	 * Appends a message, carrying the uploads `files`; a repeated id returns the stored one (`created: false`) and writes
	 * nothing.
	 */
	async append(
		message: Omit<ChatMessage, "seq" | "submitted" | "utc_offset" | "files"> & { utc_offset?: number },
		files: string[] = [],
	): Promise<{ message: ChatMessage; created: boolean }> {
		return this.db.transaction(async (tx) => {
			const existing = await tx.get<ChatMessage>("SELECT * FROM chat_messages WHERE id = ?", message.id);
			if (existing !== undefined) return { message: await this.#withFile(existing, tx), created: false };
			await tx.run(
				"INSERT INTO chat_messages (id, author, text, ts, utc_offset) VALUES (?, ?, ?, ?, ?)",
				message.id,
				message.author,
				message.text,
				message.ts,
				message.utc_offset ?? null,
			);
			for (const file of files) await tx.run("UPDATE chat_files SET message = ? WHERE id = ?", message.id, file);
			const stored = await tx.get<ChatMessage>("SELECT * FROM chat_messages WHERE id = ?", message.id);
			if (stored === undefined) throw new Error(`message ${message.id} was not stored`);
			return { message: await this.#withFile(stored, tx), created: true };
		});
	}
	async message(id: string): Promise<ChatMessage | undefined> {
		const row = await this.db.get<ChatMessage>("SELECT * FROM chat_messages WHERE id = ?", id);
		return row && this.#withFile(row);
	}
	async markSubmitted(id: string) {
		await this.db.run("UPDATE chat_messages SET submitted = 1 WHERE id = ?", id);
	}
	/** Messages of people that reached the log but not the core, e.g. after a crash between the two. */
	async pendingSubmissions() {
		return this.#withFiles(
			await this.db.all<ChatMessage>("SELECT * FROM chat_messages WHERE submitted = 0 AND author != ? ORDER BY seq", BOT),
		);
	}
	/** Messages after `afterSeq`, oldest first. */
	async since(afterSeq: number, limit = 200) {
		return this.#withFiles(
			await this.db.all<ChatMessage>("SELECT * FROM chat_messages WHERE seq > ? ORDER BY seq LIMIT +?", afterSeq, limit),
		);
	}
}
