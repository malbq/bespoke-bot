// A copy of what cannot be made again, outside this machine: the database, the keys, and the files sent in the chat, in
// the Dropbox. All of it is encrypted (age) for a key that only the owner has: this machine can write a backup, and not
// read one, and neither can the bot, which reads the Dropbox. The services' logins stay out: they are renewed all the
// time, so an old copy is worth nothing, and signing in again is easy.
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { loadConfig } from "./config.ts";
import type { Db } from "./db.ts";

const run = promisify(execFile);
type Paths = Pick<ReturnType<typeof loadConfig>, "dbPath" | "keyPath" | "chatFilesPath" | "files">;

/** One file, under names that say nothing. Dropbox keeps the days before, as earlier versions of it. */
const FOLDER = ".bespoke-bot";
const FILE = "data";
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

/** Writes the backup over the last one. Returns what it did, in words. */
export async function backup(db: Db, paths: Paths): Promise<string> {
	if (paths.files === undefined) throw new Error("sem BOT_FILES, não há onde guardar o backup");
	const data = dirname(paths.dbPath);
	const folder = join(paths.files, FOLDER);
	await mkdir(folder, { recursive: true });
	// The Dropbox client, in the group, sends only what it can read and write.
	await chmod(folder, 0o2770);
	const stage = await mkdtemp(join(data, "backup-"));
	try {
		await db.run("VACUUM INTO ?", join(stage, "bot.sqlite"));
		const names = ["bot.sqlite"];
		for (const path of [paths.keyPath, join(data, "app.keystore")]) {
			const found = await readFile(path).catch(() => undefined);
			if (found === undefined) continue;
			await writeFile(join(stage, basename(path)), found, { mode: 0o600 });
			names.push(basename(path));
		}
		// Only the ones in a message: an upload could change while it is read.
		const sent = await db.all<{ id: string; name: string }>("SELECT id, name FROM chat_files WHERE message IS NOT NULL");
		const list = join(stage, "list");
		await writeFile(list, sent.map((f) => `${join(basename(paths.chatFilesPath), f.id, f.name)}\0`).join(""));
		const archive = join(stage, "backup.tar.gz");
		await run("tar", ["-czf", archive, "-C", stage, ...names, "-C", dirname(paths.chatFilesPath), "--null", "-T", list]);
		// Dropbox ignores names that start with `.~`, so it never sees half a file; made there, it takes the folder's group.
		const half = join(folder, ".~data");
		await run("age", ["-R", recipient(paths), "-o", half, archive]);
		await chmod(half, 0o660);
		await rename(half, join(folder, FILE));
		return `${Math.ceil((await stat(join(folder, FILE))).size / 1024)} KiB, ${sent.length} anexos`;
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}
