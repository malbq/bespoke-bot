import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { BOT, ChatLog, type ChatMessage } from "../src/chatlog.ts";
import { type Db, openDb } from "../src/db.ts";
import { generateKeyPair, unseal } from "../src/noise.ts";
import { Obs } from "../src/obs.ts";
import { loadPush } from "../src/push.ts";
import { stats } from "../src/stats.ts";

type Sent = { auth: string; body: string; message: { fid: string; data: { m: string }; android: { priority: string } } };

describe("push", () => {
	let dir: string;
	let db: Db;
	let chatlog: ChatLog;
	let push: NonNullable<ReturnType<typeof loadPush>>;
	const server = generateKeyPair();
	const phone = generateKeyPair();
	const account = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const errors: string[] = [];
	const sent: Sent[] = [];
	const logins: URLSearchParams[] = [];
	/** The next answers of the fake FCM; without one, it accepts. */
	const answers: [number, object][] = [];
	const google = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		if (request.url === "/token") {
			logins.push(new URLSearchParams(body));
			return void response.end(JSON.stringify({ access_token: `acesso-${logins.length}`, expires_in: 3599 }));
		}
		assert.equal(request.url, "/v1/projects/projeto/messages:send");
		sent.push({ auth: String(request.headers.authorization), body, message: JSON.parse(body).message });
		const [status, answer] = answers.shift() ?? [200, { name: "projects/projeto/messages/1" }];
		response.writeHead(status).end(JSON.stringify(answer));
	});

	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "bot-push-"));
		db = await openDb(join(dir, "bot.sqlite"));
		chatlog = new ChatLog(db);
		await new Promise<void>((resolve) => google.listen(0, "127.0.0.1", resolve));
		const api = `http://127.0.0.1:${(google.address() as AddressInfo).port}`;
		const private_key = account.privateKey.export({ type: "pkcs8", format: "pem" });
		await writeFile(
			join(dir, "fcm.json"),
			JSON.stringify({ project_id: "projeto", client_email: "bot@projeto", private_key, token_uri: `${api}/token` }),
		);
		const report = (message: string, error?: unknown) => errors.push(`${message} ${(error as Error)?.message}`);
		const options = { key: server, chatlog, obs: new Obs(db, report), report, api, retryMs: [1, 1] };
		assert.equal(loadPush(join(dir, "nada.json"), options), undefined);
		const loaded = loadPush(join(dir, "fcm.json"), options);
		assert.ok(loaded);
		push = loaded;
		await chatlog.pairDevice(await chatlog.createPairingCode(), phone.publicKey, "Ana");
	});
	after(async () => {
		google.closeAllConnections();
		google.close();
		await db.close();
		await rm(dir, { recursive: true, force: true });
	});
	beforeEach(async () => {
		sent.length = errors.length = answers.length = 0;
		for (const { id } of await chatlog.devices()) await chatlog.setFcmToken(id, "fid-1");
	});

	const message = (over: Partial<ChatMessage> = {}): ChatMessage => ({
		...{ seq: 7, id: "m7", text: "Oi, **Ana**", ts: 1, author: BOT, utc_offset: null, submitted: 1, files: [] },
		...over,
	});
	const open = (s: Sent | undefined) => JSON.parse(unseal(server.publicKey, phone, Buffer.from(s!.message.data.m, "base64")).toString());
	const outcomes = async () =>
		(await db.all<{ detail: string }>("SELECT detail FROM obs_events WHERE kind = 'push' ORDER BY id")).map((e) => e.detail);

	it("sends a notice only the phone can read", async () => {
		await push.send(message(), await chatlog.devices());
		await push.send(
			message({
				seq: 8,
				author: "1",
				text: "",
				files: [{ id: "f", person: 1, name: "conta.pdf", mime: "application/pdf", size: 1, message: "m" }],
			}),
			await chatlog.devices(),
		);
		assert.deepEqual(errors, []);
		assert.equal(sent[0]!.message.fid, "fid-1");
		assert.equal(sent[0]!.message.android.priority, "HIGH");
		assert.deepEqual(open(sent[0]), { seq: 7, author: "bot", text: "Oi, **Ana**" });
		assert.deepEqual(open(sent[1]), { seq: 8, author: "Ana", text: "conta.pdf" });
		assert.doesNotMatch(sent.map((s) => s.body).join(), /Ana|conta/);

		// One login for both, signed by the service account.
		assert.equal(logins.length, 1);
		assert.deepEqual(
			sent.map((s) => s.auth),
			["Bearer acesso-1", "Bearer acesso-1"],
		);
		const [head, claims, signature] = String(logins[0]!.get("assertion")).split(".");
		assert.ok(createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(account.publicKey, signature!, "base64url"));
		assert.equal(JSON.parse(Buffer.from(claims!, "base64url").toString()).iss, "bot@projeto");
	});

	it("fits in FCM's 4 KB, whatever the text", async () => {
		for (const char of ["a", "ã", "字", "👩", '"', "\n", "\u0001"])
			await push.send(message({ text: char.repeat(16_000) }), await chatlog.devices());
		assert.equal(sent.length, 7);
		for (const s of sent) assert.ok(s.message.data.m.length + 1 <= 4096, `${s.message.data.m.length}`);
		assert.equal(open(sent[3]).text, "👩".repeat(450));
	});

	it("tries again what may pass, and not what will not", async () => {
		answers.push([503, {}], [401, {}]);
		await push.send(message(), await chatlog.devices());
		assert.equal(sent.length, 3);
		assert.notEqual(sent[2]!.auth, sent[1]!.auth, "a refused token is not used again");
		assert.deepEqual(errors, []);

		sent.length = 0;
		answers.push([400, { error: { status: "INVALID_ARGUMENT" } }]);
		await push.send(message(), await chatlog.devices());
		assert.equal(sent.length, 1);
		assert.match(errors.join(), /FCM 400.*INVALID_ARGUMENT/);

		sent.length = 0;
		answers.push([500, {}], [500, {}], [500, {}]);
		await push.send(message(), await chatlog.devices());
		assert.equal(sent.length, 3);
	});

	it("forgets an app that is gone, and measures what became of each", async () => {
		await db.run("DELETE FROM obs_events");
		const devices = await chatlog.devices();
		answers.push([404, { error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }]);
		await push.send(message(), devices);
		assert.equal((await chatlog.devices())[0]!.fcm_token, null);
		await push.send(message(), await chatlog.devices());
		assert.equal(sent.length, 1, "nowhere to send to");
		// The app had already sent another token: that one stays.
		await chatlog.setFcmToken(devices[0]!.id, "fid-2");
		answers.push([404, { error: { details: [{ errorCode: "UNREGISTERED" }] } }]);
		await push.send(message(), devices);
		assert.equal((await chatlog.devices())[0]!.fcm_token, "fid-2");
		await push.send(message(), await chatlog.devices());
		assert.deepEqual(await outcomes(), ["off", "off", "off", "sent"]);
		assert.match(await stats(db, 1), /Notificações, por aparelho\n {2}3 sem notificação no aparelho; 1 entregues ao Google/);
	});
});
