// Files sent in the chat. The app uploads a file in parts into the bot's own folder, the chat's copy: downloads come
// from there, and the bot reads it there, only for reading, and copies it into the Dropbox when someone asks.
import { chmod, mkdir, open, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { ChatFile, ChatLog } from "./chatlog.ts";
import { byteLength, truncateBytes } from "./memory/text.ts";

/** A file, at most. */
const FILE_BYTES = 25 * 1024 * 1024;
/** One part, before base64: what fits in a frame. */
export const PART_BYTES = 32 * 1024;
/** Files in one message. */
export const MESSAGE_FILES = 10;
/** Uploads of one person not yet in a message. */
const PENDING = 10;
/** A file id from the app: it names a folder, so nothing that leaves it. */
export const FILE_ID = /^[\w-]{1,64}$/;

/** Linux takes 255 bytes, which are fewer characters in other scripts. */
const NAME_BYTES = 200;

/** A name that is safe in a folder: no slashes, control characters or leading dots, at most NAME_BYTES, extension kept. */
function cleanName(name: string) {
	const clean = name
		.replace(/[/\\\p{C}]/gu, "_")
		.trim()
		.replace(/^\.+/, "");
	const ext = extname(clean).slice(0, 12);
	const base = clean.slice(0, clean.length - extname(clean).length);
	return `${truncateBytes(base, NAME_BYTES - byteLength(ext))}${ext}` || "arquivo";
}

export class Attachments {
	readonly #chatlog: ChatLog;
	readonly #dir: string;

	/**
	 * `dir`: the chat's copies, one folder per file with its name inside, readable by the service's group, which the
	 * file tools' user is in (vm-ops skill).
	 */
	constructor(chatlog: ChatLog, dir: string) {
		this.#chatlog = chatlog;
		this.#dir = dir;
	}

	/** Where the chat keeps the file: what the bot reads. */
	path(file: Pick<ChatFile, "id" | "name">) {
		return join(this.#dir, file.id, file.name);
	}
	async #held(file: ChatFile) {
		return (await stat(this.path(file)).catch(() => undefined))?.size ?? 0;
	}

	/**
	 * Takes one part of `person`'s file: written only when it starts where the stored bytes end. The answer is how many
	 * bytes the VM holds, from which the app goes on; undefined when the file cannot be taken.
	 */
	async upload(person: number, part: { id: string; name: string; mime: string; size: number; offset: number; data: Buffer }) {
		if (!FILE_ID.test(part.id)) return undefined;
		let file = await this.#chatlog.file(part.id);
		if (file === undefined) {
			if (part.size < 1 || part.size > FILE_BYTES || (await this.#chatlog.pendingFiles(person)) >= PENDING) return undefined;
			file = await this.#chatlog.addFile({ id: part.id, person, name: cleanName(part.name), mime: part.mime, size: part.size });
		}
		if (file.person !== person || file.message !== null) return undefined;
		const held = await this.#held(file);
		if (part.offset !== held || part.data.length === 0) return held;
		if (held + part.data.length > file.size) return undefined;
		if (held === 0) {
			// The group reads it (the bot's file tools), and only the service writes it.
			await mkdir(join(this.#dir, file.id), { recursive: true });
			for (const folder of [this.#dir, join(this.#dir, file.id)]) await chmod(folder, 0o750);
		}
		const handle = await open(this.path(file), "a");
		try {
			await handle.chmod(0o640);
			await handle.write(part.data);
		} finally {
			await handle.close();
		}
		return held + part.data.length;
	}

	/** True when every one is `person`'s, complete and in no message yet: what a message can carry. */
	async ready(person: number, ids: string[]) {
		for (const id of ids) {
			const file = await this.#chatlog.file(id);
			if (file === undefined || file.person !== person || file.message !== null || (await this.#held(file)) !== file.size) {
				return false;
			}
		}
		return true;
	}

	/** Up to PART_BYTES of a sent file from `offset`; undefined when no message carries it. */
	async part(id: string, offset: number): Promise<{ file: ChatFile; data: Buffer } | undefined> {
		const file = await this.#chatlog.file(id);
		if (file?.message == null) return undefined;
		const handle = await open(this.path(file), "r").catch(() => undefined);
		if (handle === undefined) return undefined;
		try {
			const data = Buffer.alloc(Math.max(0, Math.min(PART_BYTES, file.size - offset)));
			const { bytesRead } = await handle.read(data, 0, data.length, offset);
			return { file, data: data.subarray(0, bytesRead) };
		} finally {
			await handle.close();
		}
	}
}
