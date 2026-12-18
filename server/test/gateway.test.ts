// The gateway with a real WebSocket client speaking Noise IK, over a core on the faux provider.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { WebSocket } from "ws";
import { ChatLog, GROUP, privateChat } from "../src/chatlog.ts";
import { Core } from "../src/core.ts";
import { openDb } from "../src/db.ts";
import { Gateway } from "../src/gateway.ts";
import { generateKeyPair, Initiator, type KeyPair, type Transport } from "../src/noise.ts";

const EMPTY = Buffer.alloc(0);

class Client {
	ws!: WebSocket;
	transport!: Transport;
	hello!: Record<string, unknown>;
	inbox: Record<string, unknown>[] = [];
	closed?: { code: number; reason: string };
	#waiters: (() => void)[] = [];

	static async connect(port: number, key: KeyPair, server: Buffer, payload: object) {
		const c = new Client();
		c.ws = new WebSocket(`ws://127.0.0.1:${port}`);
		await new Promise((resolve, reject) => c.ws.once("open", resolve).once("error", reject));
		const initiator = new Initiator(key, server);
		// One handler from the start: the backlog can follow msg2 in the same tick.
		let first: ((d: Buffer) => void) | undefined;
		const msg2 = new Promise<Buffer>((resolve) => (first = resolve));
		c.ws.on("message", (d) => {
			const frame = d as Buffer;
			if (first) {
				const resolve = first;
				first = undefined;
				const { payload: hello, transport } = initiator.readMessage2(frame);
				c.hello = JSON.parse(hello.toString());
				c.transport = transport;
				return resolve(frame);
			}
			c.inbox.push(JSON.parse(c.transport.receive.decrypt(EMPTY, frame).toString()));
			c.#wake();
		});
		c.ws.on("close", (code, reason) => {
			c.closed = { code, reason: reason.toString() };
			c.#wake();
		});
		c.ws.send(initiator.writeMessage1(Buffer.from(JSON.stringify(payload))));
		await msg2;
		return c;
	}
	#wake() {
		for (const w of this.#waiters.splice(0)) w();
	}
	send(value: object) {
		this.ws.send(this.transport.send.encrypt(EMPTY, Buffer.from(JSON.stringify(value))));
	}
	/** Waits for the first message (from the start of the inbox) matching, and removes it. */
	async next(match: (m: Record<string, unknown>) => boolean, ms = 5_000) {
		const end = Date.now() + ms;
		for (;;) {
			const i = this.inbox.findIndex(match);
			if (i >= 0) return this.inbox.splice(i, 1)[0];
			if (this.closed) throw new Error(`closed ${this.closed.code} ${this.closed.reason}`);
			if (Date.now() > end) throw new Error(`timed out; inbox ${JSON.stringify(this.inbox)}`);
			await new Promise<void>((resolve) => {
				this.#waiters.push(resolve);
				setTimeout(resolve, 50);
			});
		}
	}
	close() {
		this.ws.close();
	}
}

describe("gateway", () => {
	let dir: string;
	let chatlog: ChatLog;
	let core: Core;
	let gateway: Gateway;
	let server: KeyPair;
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 500_000 }] });
	const pushed: { text: string; devices: string[] }[] = [];

	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "bot-gw-"));
		const db = await openDb(join(dir, "bot.sqlite"));
		chatlog = new ChatLog(db);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		core = await Core.open({
			db,
			chatlog,
			models,
			model: { provider: model.provider, modelId: model.id },
			botName: "Zé",
			timeZone: "America/Sao_Paulo",
		});
		server = generateKeyPair();
		gateway = await Gateway.start({
			core,
			chatlog,
			key: server,
			botName: "Zé",
			port: 0,
			push: (message, devices) => pushed.push({ text: message.text, devices: devices.map((d) => d.label) }),
			limits: { burst: 40 },
		});
	});
	after(async () => {
		await gateway.close();
		await core.close();
		await rm(dir, { recursive: true, force: true });
	});

	const ana = generateKeyPair();
	const bia = generateKeyPair();

	it("refuses an unknown device and a wrong code", async () => {
		const stranger = generateKeyPair();
		const c = await Client.connect(gateway.port, stranger, server.publicKey, { v: 1 });
		assert.deepEqual(c.hello, { ok: false, error: "unknown_device" });
		await chatlog.createPairingCode("ana");
		const d = await Client.connect(gateway.port, stranger, server.publicKey, { v: 1, pair: "0000-0000" });
		assert.deepEqual(d.hello, { ok: false, error: "bad_code" });
	});

	it("refuses a client that does not know the server key", async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${gateway.port}`);
		await new Promise((resolve) => ws.once("open", resolve));
		const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
		ws.send(new Initiator(ana, generateKeyPair().publicKey).writeMessage1(Buffer.from("{}")));
		assert.equal(await closed, 4003);
	});

	it("pairs, then the bot answers in the private chat, and a reconnect syncs", async () => {
		const code = await chatlog.createPairingCode("ana");
		const c = await Client.connect(gateway.port, ana, server.publicKey, { v: 1, pair: code, label: "Pixel da Ana" });
		assert.equal(c.hello.ok, true);
		assert.equal(c.hello.person, "ana");
		assert.deepEqual(c.hello.chats, [GROUP, privateChat("ana")]);
		// The code is spent: the next device cannot use it.
		const again = await Client.connect(gateway.port, generateKeyPair(), server.publicKey, { v: 1, pair: code });
		assert.equal(again.hello.error, "bad_code");

		faux.setResponses([fauxAssistantMessage("Oi, Ana.")]);
		c.send({ type: "send", id: "a1", chat: privateChat("ana"), text: "oi" });
		const ok = await c.next((m) => m.type === "ok");
		assert.equal(ok.id, "a1");
		await c.next((m) => m.type === "typing" && m.person === "bot");
		const answer = await c.next((m) => m.type === "msg" && m.author === "bot");
		assert.equal(answer.text, "Oi, Ana.");
		assert.equal(answer.chat, privateChat("ana"));
		// Not into a chat she cannot read.
		c.send({ type: "send", id: "a2", chat: privateChat("bia"), text: "oi" });
		assert.equal((await c.next((m) => m.type === "error")).error, "chat");
		c.send({ type: "ack", seq: answer.seq });
		c.close();

		const d = await Client.connect(gateway.port, ana, server.publicKey, { v: 1, after: 0 });
		assert.equal(d.hello.ok, true);
		const mine = await d.next((m) => m.type === "msg" && m.id === "a1");
		assert.equal(mine.text, "oi");
		await d.next((m) => m.type === "msg" && m.author === "bot");
		const synced = await d.next((m) => m.type === "synced");
		assert.equal(synced.seq, answer.seq);
		assert.equal(synced.more, false);
		d.close();
		const acked = async () => (await chatlog.devices()).find((x) => x.label === "Pixel da Ana")!.acked_seq;
		for (let i = 0; i < 50 && (await acked()) !== answer.seq; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(await acked(), answer.seq);
	});

	it("shares the group with the other person, live and by push", async () => {
		await chatlog.addPerson("bia");
		const code = await chatlog.createPairingCode("bia");
		const b = await Client.connect(gateway.port, bia, server.publicKey, { v: 1, pair: code, label: "iPhone da Bia" });
		const a = await Client.connect(gateway.port, ana, server.publicKey, { v: 1 });
		a.send({ type: "send", id: "g1", chat: GROUP, text: "alguém viu a chave?" });
		await a.next((m) => m.type === "ok");
		const live = await b.next((m) => m.type === "msg" && m.id === "g1");
		assert.equal(live.author, "ana");
		// Bia does not see Ana's private chat.
		a.send({ type: "send", id: "p1", chat: privateChat("ana"), text: "segredo" });
		await a.next((m) => m.type === "ok");
		b.send({ type: "ping" });
		await b.next((m) => m.type === "pong");
		assert.equal(b.inbox.find((m) => m.id === "p1"), undefined);

		b.close();
		await new Promise((resolve) => setTimeout(resolve, 100));
		pushed.length = 0;
		a.send({ type: "send", id: "g2", chat: GROUP, text: "achei" });
		await a.next((m) => m.type === "ok");
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(pushed, [{ text: "achei", devices: ["iPhone da Bia"] }]);
		a.close();
	});

	it("closes a revoked device", async () => {
		const device = (await chatlog.devices()).find((x) => x.label === "iPhone da Bia")!;
		await chatlog.revokeDevice(device.id);
		const b = await Client.connect(gateway.port, bia, server.publicKey, { v: 1 });
		assert.equal(b.hello.error, "unknown_device");
	});
});
