// The backup, opened again with the owner's key: a copy nobody restored is not one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, chown, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { backup, createBackupKey } from "../src/backup.ts";
import { ChatLog } from "../src/chatlog.ts";
import { openDb } from "../src/db.ts";

it("opens again with the owner's key, and only with it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bot-backup-"));
	const files = join(dir, "dropbox");
	const paths = { dbPath: join(dir, "bot.sqlite"), keyPath: join(dir, "noise.key"), chatFilesPath: join(dir, "chat-files"), files };
	await mkdir(files);
	// As in production: the folder is of another group, the Dropbox client's, and what goes in it has to be too.
	const group = process.getgroups?.().find((g) => g !== process.getgid?.()) ?? process.getgid?.() ?? 0;
	await chown(files, -1, group);
	await chmod(files, 0o2770);
	await writeFile(paths.keyPath, "chave da VM");
	const db = await openDb(paths.dbPath);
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
	const day = Date.UTC(2026, 0, 1);
	assert.match(await backup(db, paths, day), /1 anexos novos/);
	for (let i = 1; i <= 15; i++) assert.match(await backup(db, paths, day + i * 86_400_000), /0 anexos novos/);
	await db.close();

	const folder = join(files, "Backup do bot");
	const kept = (await readdir(folder)).filter((f) => f.startsWith("bot-")).sort();
	assert.deepEqual([kept.length, kept[0], kept.at(-1)], [14, "bot-2026-01-03.tar.gz.age", "bot-2026-01-16.tar.gz.age"]);
	assert.deepEqual(await readdir(join(folder, "anexos")), ["enviado.age"]);
	assert.equal((await stat(folder)).mode & 0o777, 0o750, "the group, where the bot's file tools are, only reads");
	for (const file of [kept[0] ?? "", "anexos/enviado.age"]) {
		const { gid, mode } = await stat(join(folder, file));
		assert.deepEqual([gid, mode & 0o777], [group, 0o640], `${file}: the Dropbox client reads it through the group`);
	}
	assert.deepEqual(
		(await readdir(dir)).filter((f) => f.startsWith("backup-")),
		[],
		"nothing readable stays behind",
	);

	const identity = join(dir, "chave.txt");
	const open = (path: string) => execFileSync("age", ["-d", "-i", identity, path], { stdio: ["ignore", "pipe", "ignore"] });
	await writeFile(identity, execFileSync("age-keygen", { stdio: ["ignore", "pipe", "ignore"] }));
	assert.throws(() => open(join(folder, kept[0] ?? "")));
	await writeFile(identity, secret);
	assert.equal(open(join(folder, "anexos", "enviado.age")).toString(), "enviado");
	const back = join(dir, "volta");
	await mkdir(back);
	execFileSync("tar", ["-xz", "-C", back], { input: open(join(folder, kept.at(-1) ?? "")) });
	assert.equal(await readFile(join(back, "noise.key"), "utf8"), "chave da VM");
	const restored = await openDb(join(back, "bot.sqlite"));
	assert.equal((await restored.get<{ text: string }>("SELECT text FROM chat_messages"))?.text, "segredo da ana");
	await restored.close();
	await rm(dir, { recursive: true, force: true });
});
