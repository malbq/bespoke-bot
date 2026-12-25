// The gateway with a real WebSocket client speaking Noise IK, over a core on the faux provider. Each test has its own.
import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import * as fc from "fast-check";
import { type ClientOptions, WebSocket } from "ws";
import { MESSAGE_FILES, PART_BYTES } from "../src/attachments.ts";
import { downloadLink } from "../src/download.ts";
import { Gateway } from "../src/gateway.ts";
import { generateKeyPair, Initiator, type KeyPair, MAX_MESSAGE, type Transport } from "../src/noise.ts";
import { pairingLink } from "../src/pairing.ts";
import { atEnd, recording, rig, tempDir, until } from "./rig.ts";

const EMPTY = Buffer.alloc(0);
const AT = "2026-12-19T22:30:15.123-03:00";
/** A 1×1 PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

type Message = Record<string, unknown>;
type Limits = NonNullable<Parameters<typeof Gateway.start>[0]["limits"]>;

/** What the app does: connects, says hello, and reads its messages in order. */
class Client {
	readonly ws: WebSocket;
	readonly closed: Promise<number>;
	hello: Message = {};
	inbox: Message[] = [];
	#transport: Transport | undefined;
	#wake = () => {};

	private constructor(ws: WebSocket) {
		this.ws = ws;
		this.closed = new Promise((resolve) => ws.once("close", resolve));
		void this.closed.then(() => this.#wake());
	}

	static async open(port: number, options?: ClientOptions) {
		const c = new Client(new WebSocket(`ws://127.0.0.1:${port}`, options));
		await new Promise((resolve, reject) => c.ws.once("open", resolve).once("error", reject));
		return c;
	}

	async shake(key: KeyPair, server: Buffer, payload: string) {
		const initiator = new Initiator(key, server);
		const answered = new Promise<void>((resolve) => {
			this.ws.on("message", (frame: Buffer) => {
				assert.ok(frame.length <= MAX_MESSAGE, `a frame of ${frame.length} bytes`);
				// One handler from the start: the backlog can follow the answer in the same tick.
				if (this.#transport !== undefined) {
					this.inbox.push(JSON.parse(this.#transport.receive.decrypt(EMPTY, frame).toString()));
					return this.#wake();
				}
				const { payload: hello, transport } = initiator.readMessage2(frame);
				this.hello = JSON.parse(hello.toString());
				this.#transport = transport;
				resolve();
			});
		});
		this.ws.send(initiator.writeMessage1(Buffer.from(payload)));
		await Promise.race([answered, this.closed]);
		return this;
	}

	send(value: unknown) {
		assert.ok(this.#transport);
		this.ws.send(this.#transport.send.encrypt(EMPTY, Buffer.from(JSON.stringify(value))));
	}

	/** The first message with all of these values, taken out of the inbox; waits for it. */
	async next(wanted: Message): Promise<Message> {
		const what = JSON.stringify(wanted);
		const late = setTimeout(() => this.ws.terminate(), 10_000);
		try {
			for (;;) {
				const i = this.inbox.findIndex((m) => Object.entries(wanted).every(([key, value]) => m[key] === value));
				if (i >= 0) return this.inbox.splice(i, 1)[0]!;
				if (this.ws.readyState === WebSocket.CLOSED) throw new Error(`no ${what} before the end; inbox ${JSON.stringify(this.inbox)}`);
				await new Promise<void>((resolve) => (this.#wake = resolve));
			}
		} finally {
			clearTimeout(late);
		}
	}

	async error(value: unknown): Promise<unknown> {
		this.send(value);
		return (await this.next({ type: "error" })).error;
	}

	/** All that came until the gateway finished with what was sent so far. */
	async rest() {
		const after = 2 ** 40 + Math.floor(Math.random() * 2 ** 30);
		this.send({ type: "sync", after });
		await this.next({ type: "synced", seq: after });
		return this.inbox.splice(0);
	}
}

/** A gateway over a bot of its own, and how to get in. */
async function gate(t: TestContext, limits: Limits = {}, options: Parameters<typeof rig>[1] = {}) {
	const dir = await tempDir(t);
	const r = await rig(t, { path: join(dir, "bot.sqlite"), ...options });
	const key = generateKeyPair();
	const pushed: { text: string; to: string[] }[] = [];
	const gateway = await Gateway.start({
		core: r.core,
		chatlog: r.chatlog,
		key,
		port: 0,
		app: join(dir, "app.apk"),
		push: (message, devices) => pushed.push({ text: message.text, to: devices.map((d) => d.id) }),
		report: r.errors.report,
		limits: { burst: 100_000, ...limits },
	});
	atEnd(t, () => gateway.close());

	const open = async (ws?: ClientOptions) => {
		const c = await Client.open(gateway.port, ws);
		atEnd(t, () => c.ws.terminate());
		return c;
	};
	const connect = async (device: KeyPair, hello: object = {}, ws?: ClientOptions) =>
		(await open(ws)).shake(device, key.publicKey, JSON.stringify({ v: 1, ...hello }));
	/** Someone already in the chat, connected and greeted. */
	const member = async (name: string, ws?: ClientOptions) => {
		const device = generateKeyPair();
		const paired = await r.chatlog.pairDevice(await r.chatlog.createPairingCode(), device.publicKey, name);
		assert.ok(typeof paired === "object", String(paired));
		const client = await connect(device, {}, ws);
		await client.rest();
		return { client, device, id: String(paired.person), deviceId: paired.id };
	};
	return { ...r, dir, key, gateway, pushed, open, connect, member };
}

const names = (message: Message) => (message.people as { name: string }[]).map((p) => p.name);
const send = (id: string, text: string, more: object = {}) => ({ type: "send", id, text, at: AT, ...more });

describe("the door", () => {
	it("opens to no unknown device, wrong code or other version", async (t) => {
		const g = await gate(t);
		const stranger = generateKeyPair();
		await g.chatlog.createPairingCode();
		for (const [hello, error] of [
			[{}, "unknown_device"],
			[{ pair: 12345678 }, "unknown_device"],
			[{ pair: "0000-0000", name: "Ana" }, "bad_code"],
			[{ v: 2 }, "version"],
		] as const) {
			const c = await g.connect(stranger, hello);
			assert.deepEqual(c.hello, { ok: false, error });
			assert.equal(await c.closed, 4001);
		}
		for (const payload of ["", "isto não é JSON", "null", "7", "[]"])
			assert.equal((await (await g.open()).shake(stranger, g.key.publicKey, payload)).hello.error, "version", payload);
		assert.deepEqual(await g.chatlog.devices(), []);
		assert.match(g.errors.take().join(), /^gateway: failed pairing from 127\.0\.0\.1$/);
	});

	it("closes on what is not a handshake with this server", async (t) => {
		const g = await gate(t);
		const wrongKey = await (await g.open()).shake(generateKeyPair(), generateKeyPair().publicKey, "{}");
		assert.equal(await wrongKey.closed, 4003);
		for (const [frame, code] of [
			[Buffer.from("oi"), 4003],
			[Buffer.alloc(96), 4003],
			["texto", 4002],
		] as const) {
			const c = await g.open();
			c.ws.send(frame);
			assert.equal(await c.closed, code, String(frame));
		}
		const silent = await (await gate(t, { handshakeMs: 50 })).open();
		assert.equal(await silent.closed, 4000);
	});

	it("closes on a frame that was tampered with", async (t) => {
		const { client } = await (await gate(t)).member("Ana");
		client.ws.send(Buffer.alloc(40));
		assert.equal(await client.closed, 4003);
	});

	it("takes a new person with a name of their own, and each code once", async (t) => {
		const g = await gate(t);
		await g.chatlog.addPerson("Bia");
		const code = await g.chatlog.createPairingCode();
		const ana = generateKeyPair();
		// The code is still good after a name it did not take.
		for (const name of [undefined, 7, " ", "Bot", "BIA", "x".repeat(33), "a\u0000b"])
			assert.deepEqual((await g.connect(ana, { pair: code, name })).hello, { ok: false, error: "name" }, String(name));
		const c = await g.connect(ana, { pair: code, name: "  Ana  " });
		const [device] = await g.chatlog.devices();
		assert.deepEqual(c.hello, { ok: true, person: "2", device: device!.id });
		assert.ok(Date.now() - device!.last_seen_at! < 60_000);
		assert.deepEqual((await c.next({ type: "people" })).people, [
			{ id: "1", name: "Bia" },
			{ id: "2", name: "Ana" },
			{ id: "bot", name: "Bot" },
		]);
		assert.equal((await g.connect(generateKeyPair(), { pair: code, name: "Caio" })).hello.error, "bad_code");
		g.errors.take();
		// Paired: from now on the key is enough, whatever else it says.
		assert.equal((await g.connect(ana, { pair: "0000-0000" })).hello.ok, true);
	});

	it("stops guesses of the code, also a right one, after too many in a minute", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const g = await gate(t, { pairFailuresPerMinute: 2 });
		const code = await g.chatlog.createPairingCode();
		const tries: unknown[] = [];
		for (const pair of ["0000-0000", "0000-0001", code])
			tries.push(
				(await g.connect(generateKeyPair(), { pair, name: "Ana" }, { headers: { "cf-connecting-ip": "203.0.113.7" } })).hello.error,
			);
		assert.deepEqual(tries, ["bad_code", "bad_code", "try_later"]);
		// Behind the Tunnel every connection comes from this machine: the address is the one Cloudflare says.
		assert.deepEqual(g.errors.take(), Array(2).fill("gateway: failed pairing from 203.0.113.7"));
		t.mock.timers.tick(60_000);
		assert.equal((await g.connect(generateKeyPair(), { pair: code, name: "Ana" })).hello.ok, true);
	});

	it("shuts on a revoked device: at once when it writes, and within a heartbeat when it does not", async (t) => {
		const g = await gate(t);
		const { client, device, deviceId } = await g.member("Ana");
		await g.chatlog.revokeDevice(deviceId);
		client.send(send("a1", "oi"));
		assert.equal(await client.closed, 4001);
		assert.equal(await g.chatlog.message("a1"), undefined);
		assert.equal((await g.connect(device)).hello.error, "unknown_device");

		const quick = await gate(t, { heartbeatMs: 20 });
		const quiet = await quick.member("Bia");
		await quick.chatlog.revokeDevice(quiet.deviceId);
		assert.equal(await quiet.client.closed, 4001);
	});

	it("drops a connection that no longer answers, and keeps one that does", async (t) => {
		const g = await gate(t, { heartbeatMs: 50 });
		const alive = await g.member("Ana");
		const dead = await g.member("Bia", { autoPong: false });
		assert.equal(await dead.client.closed, 1006);
		assert.equal(alive.client.ws.readyState, WebSocket.OPEN);
	});

	it("closes one connection on an error of ours, which is reported, and all when it stops", async (t) => {
		const g = await gate(t);
		const ana = await g.member("Ana");
		const bia = await g.member("Bia");
		await g.db.exec("DROP TABLE chat_instructions");
		ana.client.send({ type: "instructions", version: 0, text: "x" });
		assert.equal(await ana.client.closed, 1011);
		assert.match(g.errors.take().join(), /^gateway: 127\.0\.0\.1 no such table: chat_instructions$/);
		assert.deepEqual(await bia.client.rest(), []);
		await g.gateway.close();
		assert.equal(await bia.client.closed, 1001);
	});

	it("closes on a flood, which file parts are not", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const g = await gate(t, { burst: 5, ratePerSecond: 1 });
		const { client } = await g.member("Ana");
		// At the pace it may keep, it goes on for as long as it wants.
		for (let i = 0; i < 20; i++) {
			await client.rest();
			t.mock.timers.tick(1_000);
		}
		// Silence saves up for one burst, no more.
		t.mock.timers.tick(3_600_000);
		for (let i = 0; i < 10; i++) client.send({ type: "download", id: "nada", offset: 0 });
		for (let i = 0; i < 5; i++) client.send({ type: "ack", seq: 0 });
		for (let i = 0; i < 10; i++) await client.next({ type: "error", error: "file" });
		assert.equal(client.ws.readyState, WebSocket.OPEN);
		client.send({ type: "ack", seq: 0 });
		assert.equal(await client.closed, 4008);
	});

	it("gives the installer only to who has a link that still works", async (t) => {
		const g = await gate(t);
		const url = `wss://127.0.0.1:${g.gateway.port}`;
		const get = (link: string, method = "GET") => fetch(link.replace(/^https:/, "http:"), { method });
		const link = downloadLink(url, g.key);
		assert.equal((await get(link)).status, 404, "there is no installer yet");
		await writeFile(join(g.dir, "app.apk"), "instalador");
		const good = await get(link);
		assert.equal(good.headers.get("content-type"), "application/vnd.android.package-archive");
		assert.equal(await good.text(), "instalador");
		const old = downloadLink(url, g.key, Date.now() - 3_600_001);
		const other = downloadLink(url, generateKeyPair());
		const later = link.replace(/\/app\/(\d+)/, (_, until) => `/app/${Number(until) + 1}`);
		for (const bad of [old, other, later, new URL("/", link).href, new URL("/app/", link).href])
			assert.equal((await get(bad)).status, 404, bad);
		assert.equal((await get(link, "POST")).status, 404);
	});

	it("is in the QR Code, with all the first connection needs", () => {
		const { publicKey } = generateKeyPair();
		const link = new URL(pairingLink("wss://bot.example.com", publicKey, "1234-5678"));
		assert.equal(`${link.protocol}//${link.host}`, "bot://pair");
		assert.deepEqual(Object.fromEntries(link.searchParams), {
			v: "1",
			url: "wss://bot.example.com",
			key: publicKey.toString("base64url"),
			code: "12345678",
		});
	});
});

describe("a message", () => {
	it("is confirmed, shown to the others, answered for all, and there after a reconnect", async (t) => {
		const g = await gate(t);
		const ana = await g.member("Ana");
		const bia = await g.member("Bia");
		g.faux.setResponses([fauxAssistantMessage("Na mesa.")]);
		ana.client.send(send("a1", " alguém viu a chave? "));
		const { seq } = await ana.client.next({ type: "ok", id: "a1" });
		const shown = await bia.client.next({ type: "msg", id: "a1" });
		assert.match(String(shown.ts), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		assert.deepEqual(shown, { type: "msg", seq, id: "a1", author: ana.id, text: "alguém viu a chave?", ts: shown.ts });
		for (const { client } of [ana, bia]) {
			await client.next({ type: "answering", on: true });
			const answer = await client.next({ type: "msg", author: "bot" });
			assert.equal(answer.text, "Na mesa.");
			await client.next({ type: "answering", on: false });
			// Her own message is not repeated to Ana.
			assert.deepEqual(await client.rest(), []);
		}
		ana.client.ws.close();

		const back = await g.connect(ana.device);
		back.send({ type: "sync", after: 0 });
		const synced = await back.next({ type: "synced" });
		assert.deepEqual(synced, { type: "synced", seq: Number(seq) + 1, more: false });
		assert.deepEqual(
			back.inbox.filter((m) => m.type === "msg").map((m) => m.text),
			["alguém viu a chave?", "Na mesa."],
		);
	});

	it("on its way to an answer shows as such to who connects meanwhile", async (t) => {
		const g = await gate(t);
		const ana = await g.member("Ana");
		const asked = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		g.faux.setResponses([
			async () => {
				asked.resolve();
				await held.promise;
				return fauxAssistantMessage("Pronto.");
			},
		]);
		ana.client.send(send("a1", "demora?"));
		await asked.promise;
		const again = await g.connect(ana.device);
		assert.equal((await again.next({ type: "answering" })).on, true);
		held.resolve();
		await again.next({ type: "msg", text: "Pronto." });
		assert.equal((await again.next({ type: "answering" })).on, false);
	});

	it("sent again, as after a drop, is the same one; with someone else's id it is refused", async (t) => {
		const g = await gate(t);
		const ana = await g.member("Ana");
		const bia = await g.member("Bia");
		g.faux.setResponses([fauxAssistantMessage("Oi.")]);
		ana.client.send(send("a1", "oi"));
		const first = await ana.client.next({ type: "ok" });
		await g.idle();
		ana.client.send(send("a1", "oi"));
		assert.deepEqual(await ana.client.next({ type: "ok" }), first);
		assert.equal(await bia.client.error(send("a1", "oi")), "id");
		await g.idle();
		assert.equal(g.faux.state.callCount, 1);
		assert.equal((await bia.client.rest()).filter((m) => m.type === "msg" && m.author !== "bot").length, 1);
	});

	it("needs an id, a text of up to 16 thousand characters, and the time where it was written", async (t) => {
		const g = await gate(t);
		const { client } = await g.member("Ana");
		for (const id of [undefined, "", 7, "x".repeat(65)]) assert.equal(await client.error({ ...send("", "oi"), id }), "id");
		for (const text of [undefined, "", " \n ", 7, "x".repeat(16_001)])
			assert.equal(await client.error({ ...send("a1", ""), text }), "text");
		for (const at of [undefined, 1_766_194_215_123, "2026-12-19T22:30", "ontem"])
			assert.equal(await client.error({ ...send("a1", "que horas são?"), at }), "at");
		assert.equal(await g.chatlog.message("a1"), undefined);

		g.faux.setResponses([fauxAssistantMessage("22h30.")]);
		client.send(send("a1", "x".repeat(16_000)));
		await client.next({ type: "ok" });
		const stored = (await g.chatlog.message("a1"))!;
		assert.equal(stored.utc_offset, -180);
		assert.ok(Math.abs(stored.ts - Date.now()) < 10_000, "the VM's clock orders the messages");
		await g.idle();
	});

	it("comes in pages of 200 on a sync", async (t) => {
		const g = await gate(t);
		const { client, id } = await g.member("Ana");
		for (let i = 1; i <= 201; i++) await g.chatlog.append({ id: `v${i}`, author: id, text: `${i}`, ts: i });
		client.send({ type: "sync", after: 0 });
		assert.deepEqual(await client.next({ type: "synced" }), { type: "synced", seq: 200, more: true });
		assert.equal(client.inbox.splice(0).length, 200);
		client.send({ type: "sync", after: 200 });
		assert.deepEqual(await client.next({ type: "synced" }), { type: "synced", seq: 201, more: false });
		assert.equal(client.inbox.length, 1);
	});

	it("of the bot, too big for a frame, arrives cut and says so", async (t) => {
		const g = await gate(t);
		const { client } = await g.member("Ana");
		g.faux.setResponses([fauxAssistantMessage("字".repeat(30_000)), fauxAssistantMessage("字".repeat(20_000))]);
		client.send(send("a1", "conta tudo"));
		const big = await client.next({ type: "msg", author: "bot" });
		assert.deepEqual([(big.text as string).length, big.cut], [15_000, true]);
		client.send(send("a2", "conta menos"));
		const fits = await client.next({ type: "msg", author: "bot" });
		assert.deepEqual([(fits.text as string).length, fits.cut], [20_000, undefined]);
	});
});

describe("a push", () => {
	it("goes to who is not there, and to who is but does not confirm in time; never to who wrote it", async (t) => {
		const g = await gate(t, { ackMs: 150 });
		const ana = await g.member("Ana");
		const bia = await g.member("Bia");
		const caio = await g.member("Caio");
		caio.client.ws.close();
		await caio.client.closed;
		// Connected but silent, like a phone that lost its signal.
		const silent = await g.member("Duda");
		g.faux.setResponses([fauxAssistantMessage("Na mesa.")]);
		ana.client.send(send("g1", "alguém viu a chave?"));
		for (const { client } of [ana, bia]) {
			// Confirmed and gone at once: it still counts.
			client.send({ type: "ack", seq: (await client.next({ type: "msg", author: "bot" })).seq });
			client.ws.close();
		}
		await until(() => g.pushed.length >= 4, "the pushes");
		const to = (id: string) => g.pushed.filter((p) => p.to.includes(id)).map((p) => p.text);
		assert.deepEqual(to(caio.deviceId), ["alguém viu a chave?", "Na mesa."]);
		assert.deepEqual(to(silent.deviceId), ["alguém viu a chave?", "Na mesa."]);
		assert.deepEqual([to(ana.deviceId), to(bia.deviceId)], [[], []]);
	});

	it("has the token the app sent, until it takes it back", async (t) => {
		const g = await gate(t);
		const { client } = await g.member("Ana");
		const token = async () => (await g.chatlog.devices())[0]!.fcm_token;
		for (const [sent, kept] of [
			["fid-1", "fid-1"],
			[7, "fid-1"],
			["x".repeat(4_097), "fid-1"],
			[null, null],
		] as const) {
			client.send({ type: "push", token: sent });
			await client.rest();
			assert.equal(await token(), kept);
		}
	});
});

describe("the group", () => {
	it("sees who joins and who changes name, who is the same person also on another phone", async (t) => {
		const g = await gate(t);
		const ana = await g.member("Ana");
		const joined = await g.connect(generateKeyPair(), { pair: await g.chatlog.createPairingCode(), name: "Bia" });
		const people = async (...clients: Client[]) => {
			const seen = await Promise.all(clients.map(async (c) => names(await c.next({ type: "people" }))));
			for (const one of seen) assert.deepEqual(one, seen[0]);
			return seen[0];
		};
		assert.deepEqual(await people(ana.client, joined), ["Ana", "Bia", "Bot"]);
		for (const name of ["bia", "bot", "", 7]) assert.equal(await ana.client.error({ type: "name", name }), "name", String(name));
		ana.client.send({ type: "name", name: " Ana  Paula " });
		assert.deepEqual(await people(ana.client, joined), ["Ana Paula", "Bia", "Bot"]);

		// A new phone: `bot pair "Ana Paula"` makes a code for her, and the name typed there is hers from then on.
		const code = await g.chatlog.createPairingCode(Number(ana.id));
		const phone = await g.connect(generateKeyPair(), { pair: code, name: "Ana" });
		assert.equal(phone.hello.person, ana.id);
		assert.deepEqual(await people(ana.client, joined, phone), ["Ana", "Bia", "Bot"]);

		// The bot knows both changes, so the old name in its memory is still her.
		const prompts: string[] = [];
		g.faux.setResponses([recording(prompts, "Lembro, Ana.")]);
		phone.send(send("n1", "lembra de mim?"));
		// Her other phone gets it too, as hers.
		assert.equal((await ana.client.next({ type: "msg", id: "n1" })).author, ana.id);
		await phone.next({ type: "msg", author: "bot" });
		assert.match(
			prompts[0]!,
			/\(aviso do sistema\) Ana agora se chama Ana Paula\..*\(aviso do sistema\) Ana Paula agora se chama Ana\..*\[Ana · [^\]]*\] lembra de mim\?/,
		);
		// The same name again is no news to the bot.
		phone.send({ type: "name", name: "Ana" });
		await phone.rest();
		g.faux.setResponses([recording(prompts, "Sim.")]);
		await g.ask("Ana", "e agora?");
		assert.equal(prompts[1]!.match(/aviso do sistema/g)?.length, 2);
	});

	it("names the bot, for everyone and for the model, but not as a person", async (t) => {
		const g = await gate(t);
		const { client } = await g.member("Ana");
		for (const name of ["ana", " ", 7, "x".repeat(33)])
			assert.equal(await client.error({ type: "bot_name", name }), "bot_name", String(name));
		client.send({ type: "bot_name", name: " Jarvis " });
		assert.deepEqual(names(await client.next({ type: "people" })), ["Ana", "Jarvis"]);
		assert.equal(await client.error({ type: "name", name: "jarvis" }), "name");
		assert.equal(await g.chatlog.authorName("bot"), "Jarvis");
		const prompts: string[] = [];
		g.faux.setResponses([recording(prompts, "Jarvis, às ordens.")]);
		client.send(send("j1", "qual é o seu nome?"));
		await client.next({ type: "msg", author: "bot" });
		assert.match(prompts[0]!, /Você é Jarvis, o assistente/);
	});

	it("reads and edits the instructions, and the bot joins two edits made at once", async (t) => {
		const g = await gate(t);
		const ana = await g.member("Ana");
		const bia = await g.member("Bia");
		const edit = (version: unknown, text: unknown) => ({ type: "instructions", version, text });
		const current = async (...clients: Client[]) => {
			const [first, ...others] = await Promise.all(clients.map((c) => c.next({ type: "instructions" })));
			for (const other of others) assert.deepEqual(other, first);
			return [first!.version, first!.text, first!.person];
		};
		for (const [version, text] of [
			[0, undefined],
			[0, 7],
			[0, "x".repeat(8_001)],
			[undefined, "a"],
			[-1, "a"],
		])
			assert.equal(await ana.client.error(edit(version, text)), "instructions");
		ana.client.send(edit(0, " Seja breve. "));
		assert.deepEqual(await current(ana.client, bia.client), [1, "Seja breve.", ana.id]);
		// The same edit again, after a drop: nothing to save nor to join.
		ana.client.send(edit(0, "Seja breve."));
		assert.deepEqual(await ana.client.rest(), []);

		// Bia still had the empty text open.
		const prompts: string[] = [];
		g.faux.setResponses([recording(prompts, " Seja breve e use emojis. ")]);
		bia.client.send(edit(0, "Use emojis."));
		assert.deepEqual(await current(ana.client, bia.client), [2, "Seja breve e use emojis.", "bot"]);
		assert.match(prompts[0]!, /<partida>\\n\\n<\/partida>.*<salva_primeiro>\\nSeja breve\.\\n.*<chegou_por_ultimo>\\nUse emojis\.\\n/);
		assert.equal((await g.db.all("SELECT 1 FROM obs_requests WHERE purpose = 'instructions'")).length, 1);

		g.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "fora do ar" })]);
		assert.equal(await bia.client.error(edit(1, "Fale em inglês.")), "conflict");
		assert.deepEqual(g.errors.take(), ["instructions: error fora do ar"]);
		assert.deepEqual(await current(await g.connect(bia.device)), [2, "Seja breve e use emojis.", "bot"]);
	});

	it("sees how much of the plan is used, on connect and when it changes", async (t) => {
		const g = await gate(t);
		const { client, device } = await g.member("Ana");
		const limits = {
			...{ plan: "plus", shortPercent: 3, shortMinutes: 300, shortResetAt: 1_200_000 },
			...{ longPercent: 9, longMinutes: 10_080, longResetAt: 9_000_000 },
		};
		const windows = [
			{ minutes: 300, percent: 3, resetAt: "1970-01-01T00:20:00.000Z" },
			{ minutes: 10_080, percent: 9, resetAt: "1970-01-01T02:30:00.000Z" },
		];
		await g.core.obs.limits(limits);
		const live = await client.next({ type: "plan" });
		assert.deepEqual([live.name, live.windows], ["plus", windows]);
		// Almost the same reset is not news.
		await g.core.obs.limits({ ...limits, shortResetAt: 1_201_000 });
		assert.deepEqual(await client.rest(), []);
		assert.deepEqual((await (await g.connect(device)).next({ type: "plan" })).windows, windows);
	});
});

describe("files", () => {
	const note = Buffer.from("x".repeat(PART_BYTES + 7_000));
	const png = Buffer.from(PNG, "base64");
	const upload = (id: string, bytes: Buffer, offset = 0, end = bytes.length, more: object = {}) => ({
		...{ type: "upload", id, name: "nota.txt", mime: "text/plain", size: bytes.length, offset },
		...{ data: bytes.subarray(offset, end).toString("base64"), ...more },
	});
	/** Sends it, and gives how much the VM has of it, or the error. */
	const held = async (c: Client, part: ReturnType<typeof upload>) => {
		c.send(part);
		const answer = (await c.rest()).find((m) => m.type === "uploaded" || m.type === "error");
		// Without the id, the app would not know which of its files it is about.
		assert.equal(answer?.id, /^\w+$/.test(part.id) ? part.id : undefined);
		return answer?.error ?? answer?.size;
	};
	const withFiles = async (t: TestContext) => {
		const dir = await tempDir(t);
		await mkdir(join(dir, "dropbox"));
		const kept = join(dir, "chat-files");
		return { ...(await gate(t, {}, { files: join(dir, "dropbox"), chatFiles: kept })), kept };
	};

	it("go up in parts, from where the VM says it stopped, and come down whole", async (t) => {
		const g = await withFiles(t);
		const ana = (await g.member("Ana")).client;
		const bia = (await g.member("Bia")).client;
		assert.equal(await held(ana, upload("f1", note, 0, PART_BYTES)), PART_BYTES);
		assert.equal(await held(ana, upload("f1", note, 0, 100)), PART_BYTES, "sent again, as after a reconnect");
		assert.equal(await ana.error(send("s0", "", { files: ["f1"] })), "files", "still incomplete");
		assert.equal(await held(ana, upload("f1", note, PART_BYTES)), note.length);
		assert.equal(await held(ana, upload("f1", note, note.length)), note.length);
		g.faux.setResponses([fauxAssistantMessage("Li.")]);
		ana.send(send("s1", "", { files: ["f1"] }));
		await bia.next({ type: "msg", id: "s1" });

		const parts: Buffer[] = [];
		for (let offset = 0; offset < note.length; offset += parts.at(-1)!.length) {
			bia.send({ type: "download", id: "f1", offset });
			const { data, size } = await bia.next({ type: "part", id: "f1", offset });
			assert.equal(size, note.length);
			parts.push(Buffer.from(String(data), "base64"));
		}
		assert.equal(parts.length, 2);
		assert.deepEqual(Buffer.concat(parts), note);
		bia.send({ type: "download", id: "f1", offset: note.length + 1 });
		assert.equal((await bia.next({ type: "part" })).data, "", "nothing after the end");
		await g.idle();
	});

	it("reach the bot by their path, and a photo also as an image; the bot cannot change them", async (t) => {
		const g = await withFiles(t);
		const ana = (await g.member("Ana")).client;
		const bia = (await g.member("Bia")).client;
		await held(ana, upload("f1", note.subarray(0, 10)));
		await held(ana, upload("f2", png, 0, png.length, { name: "../.foto.png", mime: "image/png" }));
		const prompts: string[] = [];
		g.faux.setResponses([recording(prompts, "Que foto bonita.")]);
		ana.send(send("s1", "", { files: ["f1", "f2"] }));
		assert.deepEqual((await bia.next({ type: "msg", id: "s1" })).files, [
			{ id: "f1", name: "nota.txt", mime: "text/plain", size: 10 },
			{ id: "f2", name: "_.foto.png", mime: "image/png", size: png.length },
		]);
		await bia.next({ type: "msg", author: "bot" });
		assert.match(prompts[0]!, /\(anexo: [^)]*chat-files\/f1\/nota\.txt\)\\n\(anexo: [^)]*chat-files\/f2\/_\.foto\.png\)/);
		assert.ok(prompts[0]!.includes(`"type":"image","data":"${PNG}"`));
		assert.deepEqual(await readFile(join(g.kept, "f2", "_.foto.png")), png);
		// Its tools read them through the folder's group.
		assert.equal((await stat(join(g.kept, "f2", "_.foto.png"))).mode & 0o777, 0o640);
		assert.equal((await stat(join(g.kept, "f2"))).mode & 0o777, 0o750);

		// The message again is the same one; a file goes in one message only.
		ana.send(send("s1", "", { files: ["f1", "f2"] }));
		await ana.next({ type: "ok", id: "s1" });
		assert.equal(await ana.error(send("s2", "de novo", { files: ["f1"] })), "files");
		assert.equal(await held(ana, upload("f1", note.subarray(0, 10))), "upload", "it is in the chat already");
		await g.idle();
	});

	it("keep a name that is safe as a file's, in any script", async (t) => {
		const g = await withFiles(t);
		const { client } = await g.member("Ana");
		for (const [i, [name, kept]] of Object.entries([
			["a/b\\c\u0000.txt", "a_b_c_.txt"],
			["...", "arquivo"],
			[`${"字".repeat(120)}.png`, `${"字".repeat(64)}….png`],
			["👩".repeat(100), `${"👩".repeat(49)}…`],
		] as const)) {
			assert.equal(await held(client, upload(`n${i}`, png, 0, png.length, { name })), png.length);
			assert.equal((await g.chatlog.file(`n${i}`))!.name, kept);
		}
	});

	it("are refused when too big, too many, malformed or someone else's", async (t) => {
		const g = await withFiles(t);
		const ana = (await g.member("Ana")).client;
		const bia = (await g.member("Bia")).client;
		for (const bad of [
			upload("g1", png, 0, png.length, { size: 25 * 1024 * 1024 + 1 }),
			upload("g1", png, 0, png.length, { size: 0 }),
			upload("g1", note), // more than a part
			upload("g1", png, 0, png.length, { size: png.length - 1 }),
			upload("../noise", png),
			upload("g1", png, 0, png.length, { mime: "imagem" }),
			upload("g1", png, 0, png.length, { name: "" }),
			upload("g1", png, 0, png.length, { offset: -1 }),
		])
			assert.equal(await held(ana, bad), "upload", JSON.stringify({ ...bad, data: "" }));

		await held(ana, upload("f1", png));
		assert.equal(await held(bia, upload("f1", png, png.length)), "upload");
		for (const files of [["nada"], ["f1", "f1"], ["../noise"], "f1", [7], Array.from({ length: MESSAGE_FILES + 1 }, (_, i) => `f${i}`)])
			assert.equal(await ana.error(send("s0", "oi", { files })), "files", JSON.stringify(files));
		assert.equal(await bia.error(send("s0", "", { files: ["f1"] })), "files");
		// Only files in a message come down.
		for (const id of ["f1", "nada", "../noise"]) {
			bia.send({ type: "download", id, offset: 0 });
			assert.deepEqual(await bia.next({ type: "error" }), { type: "error", ...(id !== "../noise" && { id }), error: "file" });
		}

		// Ten waiting for a message at most: "f1" and "g1", which began with the wrong size, are two of them.
		for (let i = 0; i < 8; i++) assert.equal(await held(ana, upload(`p${i}`, png)), png.length);
		assert.equal(await held(ana, upload("p8", png)), "upload");
		assert.equal(await held(bia, upload("b1", png)), png.length, "each person has their own ten");
	});
});

it("survives any message a paired device can send", async (t) => {
	const g = await gate(t);
	const { client } = await g.member("Ana");
	const type = fc.constantFrom("ack", "sync", "instructions", "name", "bot_name", "push", "send", "upload", "download", "?", "__proto__");
	const field = fc.oneof(fc.jsonValue(), fc.constantFrom("", -1, 2 ** 53));
	// No valid `send` here: it would ask the bot for an answer.
	const text = fc.constantFrom("", " ", null, 7);
	const message = fc.record(
		{ type, id: field, version: field, seq: field, after: field, token: field, files: field, at: field, offset: field, text, name: field },
		{ requiredKeys: [] },
	);
	await fc.assert(
		fc.asyncProperty(fc.oneof(message, fc.jsonValue()), async (value) => {
			client.send(value);
			await client.rest();
		}),
		{ numRuns: 300 },
	);
});
