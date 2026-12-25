import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { BOT, ChatLog, type ChatMessage } from "../src/chatlog.ts";
import { openDb } from "../src/db.ts";
import { generateKeyPair, unseal } from "../src/noise.ts";
import { Obs } from "../src/obs.ts";
import { loadPush } from "../src/push.ts";
import { stats } from "../src/stats.ts";
import { atEnd, reports, tempDir } from "./rig.ts";

type Sent = { auth: string; body: string; message: { fid: string; data: { m: string }; android: { priority: string } } };
type Answer = [status: number, body: object, headers?: Record<string, string>];

const server = generateKeyPair();
const phone = generateKeyPair();
const account = generateKeyPairSync("rsa", { modulusLength: 2048 });

const message = (over: Partial<ChatMessage> = {}): ChatMessage => ({
	...{ seq: 7, id: "m7", text: "Oi, **Ana**", ts: 1, author: BOT, utc_offset: null, submitted: 1, files: [] },
	...over,
});
const open = (s: Sent | undefined) => JSON.parse(unseal(server.publicKey, phone, Buffer.from(s!.message.data.m, "base64")).toString());
const GONE = { error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } };

/** Notifications to Ana's phone, through a fake Google. */
async function pushing(t: TestContext) {
	const dir = await tempDir(t);
	const db = await openDb(":memory:");
	atEnd(t, () => db.close());
	const chatlog = new ChatLog(db);
	const sent: Sent[] = [];
	const logins: URLSearchParams[] = [];
	/** Google's next answers, to messages and to logins; without one, it accepts. */
	const answers: Answer[] = [];
	const loginAnswers: Answer[] = [];
	const google = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		let answer: Answer | undefined;
		if (request.url === "/token") {
			logins.push(new URLSearchParams(body));
			answer = loginAnswers.shift() ?? [200, { access_token: `acesso-${logins.length}`, expires_in: 3599 }];
		} else {
			assert.equal(request.url, "/v1/projects/projeto/messages:send");
			sent.push({ auth: String(request.headers.authorization), body, message: JSON.parse(body).message });
			answer = answers.shift() ?? [200, { name: "projects/projeto/messages/1" }];
		}
		response.writeHead(answer[0], answer[2]).end(JSON.stringify(answer[1]));
	});
	await new Promise<void>((resolve) => google.listen(0, "127.0.0.1", resolve));
	atEnd(t, () => {
		google.closeAllConnections();
		google.close();
	});
	const api = `http://127.0.0.1:${(google.address() as AddressInfo).port}`;
	const private_key = account.privateKey.export({ type: "pkcs8", format: "pem" });
	const path = join(dir, "fcm.json");
	await writeFile(path, JSON.stringify({ project_id: "projeto", client_email: "bot@projeto", private_key, token_uri: `${api}/token` }));
	const errors = reports(t);
	const push = loadPush(path, { key: server, chatlog, obs: new Obs(db, errors.report), report: errors.report, api, retryMs: [1, 1] });
	assert.ok(push);
	await chatlog.pairDevice(await chatlog.createPairingCode(), phone.publicKey, "Ana");
	await chatlog.setFcmToken((await chatlog.devices())[0]!.id, "fid-1");
	const device = (await chatlog.devices())[0]!;
	return {
		...{ db, chatlog, sent, logins, answers, loginAnswers, errors, device },
		send: async (over?: Partial<ChatMessage>) => push.send(message(over), await chatlog.devices()),
		sendTo: push.send.bind(push),
		outcomes: async () =>
			(await db.all<{ detail: string }>("SELECT detail FROM obs_events WHERE kind = 'push' ORDER BY id")).map((e) => e.detail),
	};
}

it("is off without the key file, and does not start with one it cannot read", async (t) => {
	const dir = await tempDir(t);
	const db = await openDb(":memory:");
	atEnd(t, () => db.close());
	const { report } = reports(t);
	const options = { key: server, chatlog: new ChatLog(db), obs: new Obs(db, report), report };
	assert.equal(loadPush(join(dir, "nada.json"), options), undefined);
	await writeFile(join(dir, "fcm.json"), "{");
	assert.throws(() => loadPush(join(dir, "fcm.json"), options), SyntaxError);
	await chmod(join(dir, "fcm.json"), 0o000);
	if (process.getuid?.() !== 0) assert.throws(() => loadPush(join(dir, "fcm.json"), options), { code: "EACCES" });
});

it("sends a notice only the phone can read", async (t) => {
	const p = await pushing(t);
	await p.send();
	const file = { id: "f", person: 1, mime: "application/pdf", size: 1, message: "m" };
	await p.send({
		...{ seq: 8, author: "1", text: "" },
		files: [
			{ ...file, name: "conta.pdf" },
			{ ...file, name: "recibo.pdf" },
		],
	});
	assert.equal(p.sent[0]!.message.fid, "fid-1");
	assert.equal(p.sent[0]!.message.android.priority, "HIGH");
	assert.deepEqual(open(p.sent[0]), { seq: 7, author: "Bot", text: "Oi, **Ana**" });
	assert.deepEqual(open(p.sent[1]), { seq: 8, author: "Ana", text: "conta.pdf, recibo.pdf" });
	assert.doesNotMatch(p.sent.map((s) => s.body).join(), /Ana|conta/);

	// One login for both, signed by the service account.
	assert.equal(p.logins.length, 1);
	assert.deepEqual(
		p.sent.map((s) => s.auth),
		["Bearer acesso-1", "Bearer acesso-1"],
	);
	const [head, claims, signature] = String(p.logins[0]!.get("assertion")).split(".");
	assert.ok(createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(account.publicKey, signature!, "base64url"));
	assert.equal(JSON.parse(Buffer.from(claims!, "base64url").toString()).iss, "bot@projeto");
});

it("fits in FCM's 4 KB, whatever the text", async (t) => {
	const p = await pushing(t);
	const chars = ["a", "ã", "字", "👩", '"', "\n", "\u0001"];
	for (const char of chars) await p.send({ text: char.repeat(16_000) });
	assert.equal(p.sent.length, chars.length);
	for (const [i, s] of p.sent.entries()) {
		assert.ok(s.message.data.m.length + 1 <= 4096, `${s.message.data.m.length}`);
		assert.equal(open(s).text, chars[i]!.repeat(450));
	}
});

it("tries again what may pass", async (t) => {
	const p = await pushing(t);
	p.answers.push([503, {}], [401, {}]);
	await p.send();
	assert.deepEqual(
		p.sent.map((s) => s.auth),
		["Bearer acesso-1", "Bearer acesso-1", "Bearer acesso-2"],
		"a refused token is not used again",
	);
	p.answers.push([429, {}, { "retry-after": "0.2" }]);
	const start = Date.now();
	await p.send();
	assert.ok(Date.now() - start >= 190, "waits as long as Google asks");
	assert.equal(p.sent.length, 5);
	assert.deepEqual(await p.outcomes(), ["sent", "sent"]);
});

it("gives up on what will not pass, and says so", async (t) => {
	const p = await pushing(t);
	p.answers.push([400, { error: { status: "INVALID_ARGUMENT" } }]);
	await p.send();
	assert.equal(p.sent.length, 1);
	assert.deepEqual(p.errors.take(), ['push FCM 400: {"error":{"status":"INVALID_ARGUMENT"}}']);

	p.answers.push([500, {}], [500, {}], [500, {}]);
	await p.send();
	assert.equal(p.sent.length, 4);
	assert.deepEqual(p.errors.take(), ["push FCM 500: {}"]);
	assert.deepEqual(await p.outcomes(), ["failed", "failed"]);
});

it("signs in again after a login that failed, and never tells Google's answer to it", async (t) => {
	const p = await pushing(t);
	p.loginAnswers.push([500, { segredo: 1 }]);
	await p.send();
	assert.equal(p.sent.length, 1);

	p.answers.push([401, {}]);
	p.loginAnswers.push([403, { segredo: 1 }], [403, { segredo: 1 }]);
	await p.send();
	assert.deepEqual(p.errors.take(), ["push Google login: 403"]);
	await p.send();
	assert.deepEqual(await p.outcomes(), ["sent", "failed", "sent"]);
});

it("forgets an app that is gone, and measures what became of each", async (t) => {
	const p = await pushing(t);
	p.answers.push([404, GONE]);
	await p.send();
	assert.equal((await p.chatlog.devices())[0]!.fcm_token, null);
	await p.send();
	assert.equal(p.sent.length, 1, "nowhere to send to");
	// The app had already sent another token: that one stays.
	await p.chatlog.setFcmToken(p.device.id, "fid-2");
	p.answers.push([404, GONE]);
	await p.sendTo(message(), [p.device]);
	assert.equal((await p.chatlog.devices())[0]!.fcm_token, "fid-2");
	await p.send();
	assert.deepEqual(await p.outcomes(), ["off", "off", "off", "sent"]);
	assert.match(await stats(p.db, 1), /Notificações, por aparelho\n {2}3 sem notificação no aparelho; 1 entregues ao Google/);
});

it("sends to the other phones when one fails", async (t) => {
	const p = await pushing(t);
	await p.sendTo(message(), [{ ...p.device, public_key: Buffer.alloc(32) }, p.device]);
	assert.deepEqual(p.errors.take(), ["push invalid public key"]);
	assert.equal(p.sent.length, 1);
	assert.deepEqual((await p.outcomes()).sort(), ["failed", "sent"]);
});
