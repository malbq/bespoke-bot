// Chats, their log, people and their devices. Only the gateway and the delivery tasks write here.
import { createHash, randomInt, randomUUID } from "node:crypto";
import type { Db } from "./db.ts";

export const BOT = "bot";
/** The first chat, created on first use: pi-durable's root conversation. */
export const DEFAULT_CHAT = "geral";

export type ChatMessage = {
	seq: number;
	id: string;
	chat: string;
	entry_id: string | null;
	author: string;
	text: string;
	ts: number;
	submitted: number;
};
export type Device = {
	id: string;
	person: string;
	label: string;
	public_key: Uint8Array;
	fcm_token: string | null;
	acked_seq: number;
	revoked_at: number | null;
};
export type Chat = {
	id: string;
	title: string;
	instructions: string | null;
	conversation_id: string | null;
	parent: string | null;
	parent_message: string | null;
	archived_at: number | null;
};
const CHAT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const CHAT_COLUMNS = "id, title, instructions, conversation_id, parent, parent_message, archived_at";

const hashCode = (code: string) => createHash("sha256").update(code.replace(/\D/g, "")).digest("hex");

export class ChatLog {
	readonly db: Db;
	constructor(db: Db) {
		this.db = db;
	}

	chat(id: string) {
		return this.db.get<Chat>(`SELECT ${CHAT_COLUMNS} FROM chat_chats WHERE id = ?`, id);
	}
	/** Open chats, oldest first. */
	chats() {
		return this.db.all<Chat>(`SELECT ${CHAT_COLUMNS} FROM chat_chats WHERE archived_at IS NULL ORDER BY created_at`);
	}
	chatByConversation(conversationId: string) {
		return this.db.get<Chat>(`SELECT ${CHAT_COLUMNS} FROM chat_chats WHERE conversation_id = ?`, conversationId);
	}
	/** Registers a chat without a conversation yet; the core creates and links it. A repeated id changes nothing. */
	async addChat(chat: { id: string; title: string; instructions?: string | null; parent?: string | null; parentMessage?: string | null }) {
		if (!CHAT_ID.test(chat.id)) throw new Error(`invalid chat id: ${chat.id}`);
		await this.db.run(
			"INSERT OR IGNORE INTO chat_chats (id, title, instructions, parent, parent_message, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			chat.id,
			chat.title.slice(0, 80) || chat.id,
			chat.instructions ?? null,
			chat.parent ?? null,
			chat.parentMessage ?? null,
			Date.now(),
		);
	}
	async setConversation(chat: string, conversationId: string) {
		await this.db.run("UPDATE chat_chats SET conversation_id = ? WHERE id = ?", conversationId, chat);
	}
	async setInstructions(chat: string, instructions: string | null) {
		await this.db.run("UPDATE chat_chats SET instructions = ? WHERE id = ?", instructions, chat);
	}
	async archiveChat(chat: string) {
		await this.db.run("UPDATE chat_chats SET archived_at = ? WHERE id = ? AND archived_at IS NULL", Date.now(), chat);
	}

	/**
	 * Who reads which chat. Today every paired person reads every open chat; a membership rule goes here, and only
	 * here, when chats need one.
	 */
	canRead(_person: string, chat: Chat | undefined): chat is Chat {
		return chat !== undefined && chat.archived_at === null;
	}

	async addPerson(name: string) {
		if (!/^[\p{L}\p{N}_-]{1,32}$/u.test(name) || name === BOT) throw new Error(`invalid name: ${name}`);
		await this.db.run("INSERT OR IGNORE INTO chat_people (name, created_at) VALUES (?, ?)", name, Date.now());
	}
	/** Everyone, with the time zone of the device each one used last. */
	people() {
		return this.db.all<{ name: string; time_zone: string | null }>(
			`SELECT name, (SELECT time_zone FROM chat_devices WHERE person = name AND revoked_at IS NULL AND time_zone IS NOT NULL
			 ORDER BY last_seen_at DESC LIMIT 1) AS time_zone FROM chat_people ORDER BY created_at`,
		);
	}

	/** The time zone of whoever wrote last in the chat: the one who is asking. */
	async askerZone(chat: string): Promise<string | null> {
		const last = await this.db.get<{ author: string }>(
			"SELECT author FROM chat_messages WHERE chat = ? AND author != ? ORDER BY seq DESC LIMIT 1",
			chat,
			BOT,
		);
		return last === undefined ? null : this.zoneOf(last.author);
	}
	/** Where the person is, by the device used last; null when no device said. */
	async zoneOf(person: string): Promise<string | null> {
		return (await this.people()).find((p) => p.name === person)?.time_zone ?? null;
	}

	/** A one-time code of 8 digits, valid for `ttlMs`. Only its hash is stored. */
	async createPairingCode(person: string, ttlMs = 10 * 60_000) {
		await this.addPerson(person);
		const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
		await this.db.run(
			"INSERT INTO chat_pairing_codes (code_hash, person, expires_at) VALUES (?, ?, ?)",
			hashCode(code),
			person,
			Date.now() + ttlMs,
		);
		return `${code.slice(0, 4)}-${code.slice(4)}`;
	}

	/** Uses the code and registers the device in one transaction; undefined when the code is wrong, used or expired. */
	async pairDevice(code: string, publicKey: Uint8Array, label: string): Promise<Device | undefined> {
		return this.db.transaction(async (tx) => {
			const row = await tx.get<{ person: string; expires_at: number; used_at: number | null }>(
				"SELECT person, expires_at, used_at FROM chat_pairing_codes WHERE code_hash = ?",
				hashCode(code),
			);
			if (row === undefined || row.used_at !== null || row.expires_at < Date.now()) return undefined;
			await tx.run("UPDATE chat_pairing_codes SET used_at = ? WHERE code_hash = ?", Date.now(), hashCode(code));
			const existing = await tx.get<Device>("SELECT * FROM chat_devices WHERE public_key = ?", publicKey);
			if (existing !== undefined) {
				// Re-pairing a revoked key gives it back to the person who holds the new code.
				await tx.run("UPDATE chat_devices SET person = ?, label = ?, revoked_at = NULL WHERE id = ?", row.person, label, existing.id);
				return { ...existing, person: row.person, label, revoked_at: null };
			}
			const device = {
				id: randomUUID(),
				person: row.person,
				label: label.slice(0, 64) || "aparelho",
				public_key: publicKey,
				fcm_token: null,
				acked_seq: 0,
				revoked_at: null,
			};
			await tx.run(
				"INSERT INTO chat_devices (id, person, label, public_key, created_at) VALUES (?, ?, ?, ?, ?)",
				device.id,
				device.person,
				device.label,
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
		return this.db.all<Device & { last_seen_at: number | null }>("SELECT * FROM chat_devices ORDER BY created_at");
	}
	async revokeDevice(id: string) {
		return (await this.db.runCounted("UPDATE chat_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", Date.now(), id)) > 0;
	}
	/** The device is here, in `timeZone` if it said so. */
	async touchDevice(id: string, timeZone?: string) {
		await this.db.run(
			"UPDATE chat_devices SET last_seen_at = ?, time_zone = COALESCE(?, time_zone) WHERE id = ?",
			Date.now(),
			timeZone ?? null,
			id,
		);
	}
	async setFcmToken(id: string, token: string | null) {
		await this.db.run("UPDATE chat_devices SET fcm_token = ? WHERE id = ?", token, id);
	}
	async ack(deviceId: string, seq: number) {
		await this.db.run("UPDATE chat_devices SET acked_seq = MAX(acked_seq, ?) WHERE id = ?", seq, deviceId);
	}

	/** Appends a message; a repeated id returns the stored one (`created: false`) and writes nothing. */
	async append(message: Omit<ChatMessage, "seq" | "submitted">): Promise<{ message: ChatMessage; created: boolean }> {
		return this.db.transaction(async (tx) => {
			const existing = await tx.get<ChatMessage>("SELECT * FROM chat_messages WHERE id = ?", message.id);
			if (existing !== undefined) return { message: existing, created: false };
			await tx.run(
				"INSERT INTO chat_messages (id, chat, entry_id, author, text, ts) VALUES (?, ?, ?, ?, ?, ?)",
				message.id,
				message.chat,
				message.entry_id,
				message.author,
				message.text,
				message.ts,
			);
			const stored = await tx.get<ChatMessage>("SELECT * FROM chat_messages WHERE id = ?", message.id);
			if (stored === undefined) throw new Error(`message ${message.id} was not stored`);
			return { message: stored, created: true };
		});
	}
	async setEntry(id: string, entryId: string) {
		await this.db.run("UPDATE chat_messages SET entry_id = ? WHERE id = ? AND entry_id IS NULL", entryId, id);
	}
	message(id: string) {
		return this.db.get<ChatMessage>("SELECT * FROM chat_messages WHERE id = ?", id);
	}
	async markSubmitted(id: string) {
		await this.db.run("UPDATE chat_messages SET submitted = 1 WHERE id = ?", id);
	}
	/** Messages of people that reached the log but not the core, e.g. after a crash between the two. */
	pendingSubmissions() {
		return this.db.all<ChatMessage>("SELECT * FROM chat_messages WHERE submitted = 0 AND author != ? ORDER BY seq", BOT);
	}
	/** Messages after `afterSeq` in the chats `person` reads, oldest first. */
	async since(person: string, afterSeq: number, limit = 200) {
		const chats = (await this.chats()).filter((c) => this.canRead(person, c)).map((c) => c.id);
		if (chats.length === 0) return [];
		return this.db.all<ChatMessage>(
			`SELECT * FROM chat_messages WHERE seq > ? AND chat IN (${chats.map(() => "?").join(", ")}) ORDER BY seq LIMIT +?`,
			afterSeq,
			...chats,
			limit,
		);
	}
	async lastSeq() {
		return (await this.db.get<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM chat_messages"))?.seq ?? 0;
	}
}
