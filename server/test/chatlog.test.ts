// The chat's log and who may enter it, and a database from before.
import assert from "node:assert/strict";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { ChatLog } from "../src/chatlog.ts";
import { openDb } from "../src/db.ts";
import { generateKeyPair } from "../src/noise.ts";
import { atEnd, tempDir } from "./rig.ts";

async function log(t: TestContext) {
	const db = await openDb(":memory:");
	atEnd(t, () => db.close());
	return new ChatLog(db);
}

it("takes names as people write them, one person each, whatever the case and the spaces", async (t) => {
	const chatlog = await log(t);
	assert.equal((await chatlog.addPerson("  Ana \t Paula "))?.name, "Ana Paula");
	// 32 characters, as people count them: an emoji is one.
	assert.equal((await chatlog.addPerson("👩".repeat(32)))?.id, 2);
	// Emojis made of others, joined by a character that does not show: 🧑‍💻, 🧑🏽‍💻, ❤️‍🔥, 👨‍👩‍👧‍👦 and a flag.
	for (const name of [
		"\u{1F9D1}\u200D\u{1F4BB}",
		"Carlo \u{1F9D1}\u{1F3FD}\u200D\u{1F4BB}",
		"❤️\u200D🔥",
		"👨\u200D👩\u200D👧\u200D👦",
		"🇧🇷",
	]) {
		assert.equal(await chatlog.renameBot(name), true, JSON.stringify(name));
		assert.equal(await chatlog.botName(), name);
	}
	// The same character anywhere else would let two names look the same.
	const hidden = ["a\u0000b", "a\u200bb", "a\u200db", "🤖\u200d", "\u202eana"];
	for (const name of ["ana paula", "ANA  PAULA", "bot", "BOT", "", " ", "x".repeat(33), ...hidden])
		assert.equal(await chatlog.addPerson(name), undefined, JSON.stringify(name));
	assert.equal(await chatlog.rename(2, "ana paula"), false);
	assert.equal(await chatlog.rename(1, "ANA PAULA"), true, "her own name, in another case");
	assert.equal(await chatlog.rename(9, "Ninguém"), false);
	assert.equal((await chatlog.person("ana paula"))?.name, "ANA PAULA");
	assert.equal(await chatlog.authorName("9"), "9");
});

it("lets a device in with a code, once and in time", async (t) => {
	const chatlog = await log(t);
	const { publicKey } = generateKeyPair();
	const code = await chatlog.createPairingCode();
	assert.match(code, /^\d{4}-\d{4}$/);
	assert.equal(await chatlog.pairDevice(await chatlog.createPairingCode(undefined, -1), publicKey, "Ana"), "bad_code");
	assert.equal(await chatlog.pairDevice("", publicKey, "Ana"), "bad_code");
	assert.deepEqual(await chatlog.people(), [], "nobody joined with a bad code");
	const device = await chatlog.pairDevice(code.replace("-", " "), publicKey, "Ana");
	assert.ok(typeof device === "object");
	assert.equal(device.person, 1);
	assert.equal(await chatlog.pairDevice(code, generateKeyPair().publicKey, "Bia"), "bad_code");
	assert.doesNotMatch(JSON.stringify(await chatlog.db.all("SELECT * FROM chat_pairing_codes")), new RegExp(code.replace("-", "")));
});

it("gives a revoked device back, to the person the new code is for", async (t) => {
	const chatlog = await log(t);
	const { publicKey } = generateKeyPair();
	const first = await chatlog.pairDevice(await chatlog.createPairingCode(), publicKey, "Ana");
	assert.ok(typeof first === "object");
	assert.equal(await chatlog.revokeDevice(first.id), true);
	assert.equal(await chatlog.revokeDevice(first.id), false);
	assert.equal(await chatlog.deviceByKey(publicKey), undefined);
	const again = await chatlog.pairDevice(await chatlog.createPairingCode(), publicKey, "Bia");
	assert.ok(typeof again === "object");
	assert.deepEqual([again.id, again.person], [first.id, 2]);
	assert.equal((await chatlog.deviceByKey(publicKey))?.person, 2);
	assert.equal((await chatlog.devices()).length, 1);
});

it("confirms forward only", async (t) => {
	const chatlog = await log(t);
	const device = await chatlog.pairDevice(await chatlog.createPairingCode(), generateKeyPair().publicKey, "Ana");
	assert.ok(typeof device === "object");
	for (const seq of [5, 3]) await chatlog.ack(device.id, seq);
	assert.equal((await chatlog.devices())[0]!.acked_seq, 5);
});

it("opens a database from before tools had a duration, and keeps what it holds", async (t) => {
	const path = join(await tempDir(t), "bot.sqlite");
	const old = await openDb(path);
	await old.exec("ALTER TABLE obs_tools DROP COLUMN duration_ms; INSERT INTO obs_tools (ts, name, failed) VALUES (1, 'read', 0)");
	await old.close();
	// Twice: the second time there is nothing to change.
	for (let start = 1; start <= 2; start++) {
		const db = await openDb(path);
		assert.deepEqual({ ...(await db.get("SELECT name, duration_ms FROM obs_tools")) }, { name: "read", duration_ms: null });
		await db.close();
	}
});
