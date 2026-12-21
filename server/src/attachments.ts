// Files sent in the chat. The app uploads a file in parts; it waits under the bot's data until a message carries it,
// then goes to the group's inbox in the Dropbox, where anyone downloads it and the bot reads and organizes it.
import { chmod, constants, copyFile, mkdir, open, rm, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { ChatFile, ChatLog } from "./chatlog.ts";

/** A file, at most. */
const FILE_BYTES = 25 * 1024 * 1024;
/** One part, before base64: what fits in a frame. */
export const PART_BYTES = 32 * 1024;
/** Files in one message. */
export const MESSAGE_FILES = 10;
/** Uploads of one person not yet in a message. */
const PENDING = 10;
/** Where the inbox is in the files' folder. */
export const INBOX = ".bot-inbox";

/** A name that is safe in a folder: no slashes, control characters or leading dots, at most 100 characters. */
function cleanName(name: string) {
	const clean = name
		.replace(/[/\\\p{C}]/gu, "_")
		.trim()
		.replace(/^\.+/, "");
	const ext = extname(clean).slice(0, 12);
	const base = clean.slice(0, clean.length - extname(clean).length);
	return `${[...base].slice(0, 100 - ext.length).join("")}${ext}` || "arquivo";
}

export class Attachments {
	readonly #chatlog: ChatLog;
	readonly #uploads: string;
	readonly root: string;

	/** `uploads`: the bot's own folder for parts; `root`: the group's files (BOT_FILES). */
	constructor(chatlog: ChatLog, uploads: string, root: string) {
		this.#chatlog = chatlog;
		this.#uploads = uploads;
		this.root = root;
	}

	#staged(id: string) {
		return join(this.#uploads, id);
	}
	async #held(id: string) {
		return (await stat(this.#staged(id)).catch(() => undefined))?.size ?? 0;
	}

	/**
	 * Takes one part of `person`'s file: written only when it starts where the stored bytes end. The answer is how many
	 * bytes the VM holds, from which the app goes on; undefined when the file cannot be taken.
	 */
	async upload(person: number, part: { id: string; name: string; mime: string; size: number; offset: number; data: Buffer }) {
		let file = await this.#chatlog.file(part.id);
		if (file === undefined) {
			if (part.size < 1 || part.size > FILE_BYTES || (await this.#chatlog.pendingFiles(person)) >= PENDING) return undefined;
			file = await this.#chatlog.addFile({ id: part.id, person, name: cleanName(part.name), mime: part.mime, size: part.size });
		}
		if (file.person !== person || file.message !== null) return undefined;
		const held = await this.#held(file.id);
		if (part.offset !== held || part.data.length === 0) return held;
		if (held + part.data.length > file.size) return undefined;
		await mkdir(this.#uploads, { recursive: true });
		const handle = await open(this.#staged(file.id), "a");
		try {
			await handle.write(part.data);
		} finally {
			await handle.close();
		}
		return held + part.data.length;
	}

	/**
	 * Copies `person`'s complete uploads to the inbox, under names no other file there has, readable by the Dropbox
	 * client's group. Undefined, with nothing copied, when one is unknown, someone else's, already sent or incomplete.
	 */
	async place(person: number, ids: string[]): Promise<{ id: string; path: string }[] | undefined> {
		for (const id of ids) {
			const file = await this.#chatlog.file(id);
			if (file === undefined || file.person !== person || file.message !== null || (await this.#held(id)) !== file.size) {
				return undefined;
			}
		}
		const inbox = join(this.root, INBOX);
		await mkdir(inbox, { recursive: true });
		const placed: { id: string; path: string }[] = [];
		for (const id of ids) {
			const name = (await this.#chatlog.file(id))?.name ?? "arquivo";
			const ext = extname(name);
			for (let n = 1; ; n++) {
				const path = join(INBOX, n === 1 ? name : `${name.slice(0, name.length - ext.length)} (${n})${ext}`);
				try {
					await copyFile(this.#staged(id), join(this.root, path), constants.COPYFILE_EXCL);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
					throw error;
				}
				await chmod(join(this.root, path), 0o660);
				placed.push({ id, path });
				break;
			}
		}
		return placed;
	}

	/** Forgets the parts of files already in a message. */
	async discard(ids: string[]) {
		for (const id of ids) await rm(this.#staged(id), { force: true });
	}

	/** Up to PART_BYTES of a sent file from `offset`; undefined when it is unknown or no longer where it was put. */
	async part(id: string, offset: number): Promise<{ file: ChatFile; data: Buffer } | undefined> {
		const file = await this.#chatlog.file(id);
		if (file?.path == null) return undefined;
		const handle = await open(join(this.root, file.path), "r").catch(() => undefined);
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
