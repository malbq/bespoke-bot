// The backup, opened again with the owner's key: a copy nobody restored is not one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, chown, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { backup, createBackupKey, hasBackupKey } from "../src/backup.ts";
import { ChatLog } from "../src/chatlog.ts";
import { openDb } from "../src/db.ts";
import { atEnd, tempDir } from "./rig.ts";

it("opens again with the owner's key, and only with it", async (t) => {
	const dir = await tempDir(t);
	const files = join(dir, "dropbox");
	const paths = { dbPath: join(dir, "bot.sqlite"), keyPath: join(dir, "noise.key"), chatFilesPath: join(dir, "chat-files"), files };
	await mkdir(files);
	// As in production: the folder is of another group, the Dropbox client's, and what goes in it has to be too.
	const group = process.getgroups?.().find((g) => g !== process.getgid?.()) ?? process.getgid?.() ?? 0;
	await chown(files, -1, group);
	await chmod(files, 0o2770);
	await writeFile(paths.keyPath, "chave da VM");
	const db = await openDb(paths.dbPath);
	atEnd(t, () => db.close());
	const chatlog = new ChatLog(db);
	const ana = Number((await chatlog.addPerson("ana"))?.id);
	for (const id of ["enviado", "pendente"]) {
		await chatlog.addFile({ id, person: ana, name: "foto.txt", mime: "text/plain", size: 4 });
		await mkdir(join(paths.chatFilesPath, id), { recursive: true });
		await writeFile(join(paths.chatFilesPath, id, "foto.txt"), id);
	}
	await chatlog.append({ id: "m1", author: String(ana), text: "segredo da ana", ts: 1 }, ["enviado"]);

	await assert.rejects(backup(db, paths), "without a key there is nothing to encrypt for");
	const secret = await createBackupKey(paths);
	await assert.rejects(createBackupKey(paths), /já existe/);
	assert.match(await backup(db, paths), /1 anexos/);
	await chatlog.append({ id: "m2", author: String(ana), text: "outro segredo", ts: 2 });
	assert.match(await backup(db, paths), /1 anexos/);

	const folder = join(files, ".bespoke-bot");
	const file = join(folder, "data");
	assert.deepEqual([await readdir(files), await readdir(folder)], [[".bespoke-bot"], ["data"]], "one file, that tells nothing");
	for (const [path, wanted] of [
		[folder, 0o770],
		[file, 0o660],
	] as const) {
		const { gid, mode } = await stat(path);
		assert.deepEqual([gid, mode & 0o777], [group, wanted], `${path}: the Dropbox client only sends what its group reads and writes`);
	}
	assert.deepEqual(
		(await readdir(dir)).filter((f) => f.startsWith("backup-")),
		[],
		"nothing readable stays behind",
	);

	const identity = join(dir, "chave.txt");
	const open = (path: string) => execFileSync("age", ["-d", "-i", identity, path], { stdio: ["ignore", "pipe", "ignore"] });
	await writeFile(identity, execFileSync("age-keygen", { stdio: ["ignore", "pipe", "ignore"] }));
	assert.throws(() => open(file));
	await writeFile(identity, secret);
	const back = join(dir, "volta");
	await mkdir(back);
	execFileSync("tar", ["-xz", "-C", back], { input: open(file) });
	assert.equal(await readFile(join(back, "noise.key"), "utf8"), "chave da VM");
	assert.equal(await readFile(join(back, "chat-files", "enviado", "foto.txt"), "utf8"), "enviado");
	assert.deepEqual(await readdir(join(back, "chat-files")), ["enviado"]);
	const restored = await openDb(join(back, "bot.sqlite"));
	atEnd(t, () => restored.close());
	const texts = await restored.all<{ text: string }>("SELECT text FROM chat_messages ORDER BY seq");
	assert.deepEqual(
		texts.map((m) => m.text),
		["segredo da ana", "outro segredo"],
	);
});

it("keeps the last one when a new one fails, and leaves nothing readable behind", async (t) => {
	const dir = await tempDir(t);
	const files = join(dir, "dropbox");
	const paths = { dbPath: join(dir, "bot.sqlite"), keyPath: join(dir, "noise.key"), chatFilesPath: join(dir, "chat-files"), files };
	const db = await openDb(paths.dbPath);
	atEnd(t, () => db.close());
	await assert.rejects(backup(db, { ...paths, files: undefined }), /BOT_FILES/);
	assert.equal(await hasBackupKey(paths), false);
	await createBackupKey(paths);
	assert.equal(await hasBackupKey(paths), true);
	// A new installation: no attachment yet, and none of the other files.
	assert.match(await backup(db, paths), /^\d+ KiB, 0 anexos$/);
	const last = await readFile(join(files, ".bespoke-bot", "data"));
	await writeFile(join(dir, "backup.pub"), "isto não é uma chave\n");
	await assert.rejects(backup(db, paths));
	assert.deepEqual(await readFile(join(files, ".bespoke-bot", "data")), last);
	assert.deepEqual(
		(await readdir(dir)).filter((f) => f.startsWith("backup-")),
		[],
	);
});
