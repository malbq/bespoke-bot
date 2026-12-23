// A copy of what cannot be made again, outside this machine: the database, the keys, and the files sent in the chat, in
// the Dropbox. All of it is encrypted (age) for a key that only the owner has: this machine can write a backup, and not
// read one, and neither can the bot, which reads the Dropbox. The services' logins stay out: they are renewed all the
// time, so an old copy is worth nothing, and signing in again is easy.
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { loadConfig } from "./config.ts";
import type { Db } from "./db.ts";

const run = promisify(execFile);
type Paths = Pick<ReturnType<typeof loadConfig>, "dbPath" | "keyPath" | "chatFilesPath" | "files">;

/** One copy of the database a day, this many days. */
const KEEP = 14;
const FOLDER = "Backup do bot";
/** The public half of the backup key: enough to write one. */
const recipient = (paths: Paths) => join(dirname(paths.dbPath), "backup.pub");

/** Makes the key and gives back its secret half, which is written nowhere. */
export async function createBackupKey(paths: Paths): Promise<string> {
	const { stdout } = await run("age-keygen");
	const secret = /^AGE-SECRET-KEY-\S+$/m.exec(stdout)?.[0];
	const pub = /public key: (age1\S+)/.exec(stdout)?.[1];
	if (secret === undefined || pub === undefined) throw new Error("o age-keygen não gerou uma chave");
	// "wx": a second key would make the first one, kept by the owner, open only the old backups.
	await writeFile(recipient(paths), `${pub}\n`, { mode: 0o600, flag: "wx" }).catch((error) => {
		throw error.code === "EEXIST" ? new Error(`já existe uma chave; para trocar, apague antes ${recipient(paths)}`) : error;
	});
	return secret;
}

export const hasBackupKey = async (paths: Paths) => (await stat(recipient(paths)).catch(() => undefined)) !== undefined;

/** Writes today's backup, and the files not there yet. Returns what it did, in words. */
export async function backup(db: Db, paths: Paths, now = Date.now()): Promise<string> {
	if (paths.files === undefined) throw new Error("sem BOT_FILES, não há onde guardar o backup");
	const data = dirname(paths.dbPath);
	const folder = join(paths.files, FOLDER);
	const attachments = join(folder, "anexos");
	for (const dir of [folder, attachments]) {
		await mkdir(dir, { recursive: true });
		// The Dropbox client, in the group, reads it; the bot's file tools, also in the group, cannot delete it.
		await chmod(dir, 0o2750);
	}
	const stage = await mkdtemp(join(data, "backup-"));
	/** Encrypted here first: the Dropbox never sees half a file. */
	const seal = async (from: string, to: string) => {
		const sealed = join(stage, "sealed.age");
		await run("age", ["-R", recipient(paths), "-o", sealed, from]);
		// Written anew, to take the folder's group: `copyFile` would bring this one's, which the Dropbox client is not in.
		await rm(to, { force: true });
		await writeFile(to, createReadStream(sealed));
		await chmod(to, 0o640);
		await rm(sealed);
	};
	try {
		await db.run("VACUUM INTO ?", join(stage, "bot.sqlite"));
		const keys = [paths.keyPath, join(data, "app.keystore")];
		const names = ["bot.sqlite"];
		for (const path of keys) {
			const name = path.slice(dirname(path).length + 1);
			const found = await readFile(path).catch(() => undefined);
			if (found === undefined) continue;
			await writeFile(join(stage, name), found, { mode: 0o600 });
			names.push(name);
		}
		const archive = join(stage, "bot.tar.gz");
		await run("tar", ["-czf", archive, "-C", stage, ...names]);
		const today = join(folder, `bot-${new Date(now).toISOString().slice(0, 10)}.tar.gz.age`);
		await seal(archive, today);

		// A file of the chat never changes: each goes once.
		const there = new Set(await readdir(attachments));
		const sent = await db.all<{ id: string; name: string }>("SELECT id, name FROM chat_files WHERE message IS NOT NULL");
		const missing = sent.filter((f) => !there.has(`${f.id}.age`));
		for (const f of missing) await seal(join(paths.chatFilesPath, f.id, f.name), join(attachments, `${f.id}.age`));

		const days = (await readdir(folder)).filter((f) => /^bot-[\d-]+\.tar\.gz\.age$/.test(f)).sort();
		for (const old of days.slice(0, -KEEP)) await rm(join(folder, old));
		return `${Math.ceil((await stat(today)).size / 1024)} KiB, ${missing.length} anexos novos`;
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}
