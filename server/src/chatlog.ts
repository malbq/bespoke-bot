// The chat's log, its people and their devices. Only the gateway, the core and the CLI write here.
import { createHash, randomInt, randomUUID } from "node:crypto";
import type { Db } from "./db.ts";

export const BOT = "bot";

export type ChatMessage = {
	seq: number;
	id: string;
	author: string;
	text: string;
	ts: number;
	/** Minutes from UTC on the clock of who wrote it; null for the bot. */
	utc_offset: number | null;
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

const hashCode = (code: string) => createHash("sha256").update(code.replace(/\D/g, "")).digest("hex");

export class ChatLog {
	readonly db: Db;
	constructor(db: Db) {
		this.db = db;
	}

	async addPerson(name: string) {
		if (!/^[\p{L}\p{N}_-]{1,32}$/u.test(name) || name === BOT) throw new Error(`invalid name: ${name}`);
		await this.db.run("INSERT OR IGNORE INTO chat_people (name, created_at) VALUES (?, ?)", name, Date.now());
	}
	people() {
		return this.db.all<{ name: string }>("SELECT name FROM chat_people ORDER BY created_at");
	}

	/** The UTC offset of the last message from a person: the clock of whoever is asking. */
	async askerOffset(): Promise<number | null> {
		const last = await this.db.get<{ utc_offset: number | null }>(
			"SELECT utc_offset FROM chat_messages WHERE author != ? ORDER BY seq DESC LIMIT 1",
			BOT,
		);
		return last?.utc_offset ?? null;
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
	async touchDevice(id: string) {
		await this.db.run("UPDATE chat_devices SET last_seen_at = ? WHERE id = ?", Date.now(), id);
	}
	async setFcmToken(id: string, token: string | null) {
		await this.db.run("UPDATE chat_devices SET fcm_token = ? WHERE id = ?", token, id);
	}
	/** The device stored everything up to `seq`. What it never confirms goes out by push. */
	async ack(deviceId: string, seq: number) {
		await this.db.run("UPDATE chat_devices SET acked_seq = MAX(acked_seq, ?) WHERE id = ?", seq, deviceId);
	}

	/** Appends a message; a repeated id returns the stored one (`created: false`) and writes nothing. */
	async append(
		message: Omit<ChatMessage, "seq" | "submitted" | "utc_offset"> & { utc_offset?: number },
	): Promise<{ message: ChatMessage; created: boolean }> {
		return this.db.transaction(async (tx) => {
			const existing = await tx.get<ChatMessage>("SELECT * FROM chat_messages WHERE id = ?", message.id);
			if (existing !== undefined) return { message: existing, created: false };
			await tx.run(
				"INSERT INTO chat_messages (id, author, text, ts, utc_offset) VALUES (?, ?, ?, ?, ?)",
				message.id,
				message.author,
				message.text,
				message.ts,
				message.utc_offset ?? null,
			);
			const stored = await tx.get<ChatMessage>("SELECT * FROM chat_messages WHERE id = ?", message.id);
			if (stored === undefined) throw new Error(`message ${message.id} was not stored`);
			return { message: stored, created: true };
		});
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
	/** Messages after `afterSeq`, oldest first. */
	since(afterSeq: number, limit = 200) {
		return this.db.all<ChatMessage>("SELECT * FROM chat_messages WHERE seq > ? ORDER BY seq LIMIT +?", afterSeq, limit);
	}
}
