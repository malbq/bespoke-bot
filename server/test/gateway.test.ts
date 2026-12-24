// The gateway with a real WebSocket client speaking Noise IK, over a core on the faux provider.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import * as fc from "fast-check";
import { WebSocket } from "ws";
import { ChatLog } from "../src/chatlog.ts";
import { Core } from "../src/core.ts";
import { openDb } from "../src/db.ts";
import { downloadLink } from "../src/download.ts";
import { Gateway } from "../src/gateway.ts";
import { generateKeyPair, Initiator, type KeyPair, type Transport } from "../src/noise.ts";
import { pairingLink } from "../src/pairing.ts";

const EMPTY = Buffer.alloc(0);
const AT = "2026-12-19T22:30:15.123-03:00";
/** A 1×1 PNG. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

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
			const [found] = i >= 0 ? this.inbox.splice(i, 1) : [];
			if (found !== undefined) return found;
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
		await mkdir(join(dir, "dropbox"));
		core = await Core.open({
			db,
			chatlog,
			models,
			model: { provider: model.provider, modelId: model.id },
			files: join(dir, "dropbox"),
			chatFiles: join(dir, "chat-files"),
		});
		server = generateKeyPair();
		gateway = await Gateway.start({
			core,
			chatlog,
			key: server,
			port: 0,
			app: join(dir, "app.apk"),
			push: (message, devices) => pushed.push({ text: message.text, devices: devices.map((d) => d.id) }),
			limits: { burst: 40, ackMs: 200 },
		});
	});
	after(async () => {
		await gateway.close();
		await core.close();
		await rm(dir, { recursive: true, force: true });
	});

	const ana = generateKeyPair();
	const bia = generateKeyPair();
	/** A person's id as the protocol has it. */
	const idOf = async (name: string) => String((await chatlog.person(name))!.id);
	const deviceOf = async (key: KeyPair) => (await chatlog.devices()).find((d) => Buffer.from(d.public_key).equals(key.publicKey))!;

	it("refuses an unknown device and a wrong code", async () => {
		const stranger = generateKeyPair();
		const c = await Client.connect(gateway.port, stranger, server.publicKey, { v: 1 });
		assert.deepEqual(c.hello, { ok: false, error: "unknown_device" });
		await chatlog.createPairingCode();
		const d = await Client.connect(gateway.port, stranger, server.publicKey, { v: 1, pair: "0000-0000" });
		assert.deepEqual(d.hello, { ok: false, error: "bad_code" });
	});

	it("puts in the QR Code what the first connection needs", () => {
		const link = new URL(pairingLink("wss://bot.example.com", server.publicKey, "1234-5678"));
		assert.equal(`${link.protocol}//${link.host}`, "bot://pair");
		assert.equal(link.searchParams.get("v"), "1");
		assert.equal(link.searchParams.get("url"), "wss://bot.example.com");
		assert.deepEqual(Buffer.from(link.searchParams.get("key")!, "base64url"), server.publicKey);
		assert.doesNotMatch(link.searchParams.get("key")!, /[=+/]/);
		assert.equal(link.searchParams.get("code"), "12345678");
	});

	it("gives the installer only to who has a link that still works", async () => {
		await writeFile(join(dir, "app.apk"), "instalador");
		const at = (link: string) => fetch(link.replace(/^https:/, "http:"));
		const link = downloadLink(`wss://127.0.0.1:${gateway.port}`, server);
		const good = await at(link);
		assert.equal(good.headers.get("content-type"), "application/vnd.android.package-archive");
		assert.equal(await good.text(), "instalador");
		const old = downloadLink(`wss://127.0.0.1:${gateway.port}`, server, Date.now() - 3_600_001);
		const other = downloadLink(`wss://127.0.0.1:${gateway.port}`, generateKeyPair());
		const later = link.replace(/\/app\/(\d+)/, (_, until) => `/app/${Number(until) + 1}`);
		for (const bad of [old, other, later, new URL("/", link).href, new URL("/app/", link).href])
			assert.equal((await at(bad)).status, 404, bad);
	});

	it("refuses a client that does not know the server key", async () => {
		const ws = new WebSocket(`ws://127.0.0.1:${gateway.port}`);
		await new Promise((resolve) => ws.once("open", resolve));
		const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
		ws.send(new Initiator(ana, generateKeyPair().publicKey).writeMessage1(Buffer.from("{}")));
		assert.equal(await closed, 4003);
	});

	it("pairs, then the bot answers, and a reconnect syncs", async () => {
		const code = await chatlog.createPairingCode();
		// Someone new needs a name, and not the bot's; the code is still good after that.
		for (const name of [undefined, " ", "Bot", "x".repeat(33), "a\u0000b"]) {
			const refused = await Client.connect(gateway.port, ana, server.publicKey, { v: 1, pair: code, name });
			assert.deepEqual(refused.hello, { ok: false, error: "name" });
		}
		const c = await Client.connect(gateway.port, ana, server.publicKey, { v: 1, pair: code, name: "  Ana  " });
		assert.equal(c.hello.ok, true);
		assert.equal(c.hello.person, await idOf("Ana"));
		assert.deepEqual((await c.next((m) => m.type === "people")).people, [
			{ id: c.hello.person, name: "Ana" },
			{ id: "bot", name: "Bot" },
		]);
		// The code is spent: the next device cannot use it.
		const again = await Client.connect(gateway.port, generateKeyPair(), server.publicKey, { v: 1, pair: code });
		assert.equal(again.hello.error, "bad_code");

		faux.setResponses([fauxAssistantMessage("Oi, Ana.")]);
		c.send({ type: "send", id: "a1", text: "oi", at: AT });
		const ok = await c.next((m) => m.type === "ok");
		assert.equal(ok.id, "a1");
		await c.next((m) => m.type === "answering" && m.on === true);
		const answer = await c.next((m) => m.type === "msg" && m.author === "bot");
		assert.equal(answer.text, "Oi, Ana.");
		await c.next((m) => m.type === "answering" && m.on === false && !c.inbox.some((x) => x.type === "msg"));
		c.send({ type: "send", id: "a2", text: "   ", at: AT });
		assert.equal((await c.next((m) => m.type === "error")).error, "text");
		c.send({ type: "ack", seq: answer.seq });
		c.close();

		const d = await Client.connect(gateway.port, ana, server.publicKey, { v: 1 });
		assert.equal(d.hello.ok, true);
		d.send({ type: "sync", after: 0 });
		const mine = await d.next((m) => m.type === "msg" && m.id === "a1");
		assert.equal(mine.text, "oi");
		await d.next((m) => m.type === "msg" && m.author === "bot");
		const synced = await d.next((m) => m.type === "synced");
		assert.equal(synced.seq, answer.seq);
		assert.equal(synced.more, false);
		d.close();
		const acked = async () => (await deviceOf(ana)).acked_seq;
		for (let i = 0; i < 50 && (await acked()) !== answer.seq; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(await acked(), answer.seq);
	});

	it("shares the chat with the other person, live, and by push when it does not arrive", async () => {
		const a = await Client.connect(gateway.port, ana, server.publicKey, { v: 1 });
		await a.next((m) => m.type === "people");
		// A name is someone's, whatever the case.
		const taken = await Client.connect(gateway.port, bia, server.publicKey, { v: 1, pair: await chatlog.createPairingCode(), name: "ANA" });
		assert.equal(taken.hello.error, "name");
		const b = await Client.connect(gateway.port, bia, server.publicKey, { v: 1, pair: await chatlog.createPairingCode(), name: "Bia" });
		const everyone = [
			{ id: await idOf("Ana"), name: "Ana" },
			{ id: await idOf("Bia"), name: "Bia" },
			{ id: "bot", name: "Bot" },
		];
		// Ana learns that Bia joined.
		assert.deepEqual((await a.next((m) => m.type === "people")).people, everyone);
		assert.deepEqual((await b.next((m) => m.type === "people")).people, everyone);
		const biaDevice = (await deviceOf(bia)).id;
		faux.setResponses([fauxAssistantMessage("Na mesa."), fauxAssistantMessage("De nada."), fauxAssistantMessage("Que bom.")]);
		a.send({ type: "send", id: "g1", text: "alguém viu a chave?", at: AT });
		await a.next((m) => m.type === "ok");
		const live = await b.next((m) => m.type === "msg" && m.id === "g1");
		assert.equal(live.author, await idOf("Ana"));
		// Every message gets an answer, and both see it.
		assert.equal((await b.next((m) => m.type === "msg" && m.author === "bot")).text, "Na mesa.");
		assert.equal((await a.next((m) => m.type === "msg" && m.author === "bot")).text, "Na mesa.");
		await core.harness.waitForIdle(BG);

		// Connected but silent, like a phone that lost its signal: what it does not confirm in time goes by push.
		const toBia = () => pushed.filter((p) => p.devices.includes(biaDevice)).map((p) => p.text);
		for (let i = 0; i < 100 && toBia().length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepEqual(toBia(), ["alguém viu a chave?", "Na mesa."]);
		pushed.length = 0;
		a.send({ type: "send", id: "g3", text: "obrigada", at: AT });
		b.send({ type: "ack", seq: (await b.next((m) => m.type === "msg" && m.id === "g3")).seq });
		b.send({ type: "ack", seq: (await b.next((m) => m.type === "msg" && m.author === "bot")).seq });
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.deepEqual(toBia(), []);

		b.close();
		await new Promise((resolve) => setTimeout(resolve, 100));
		pushed.length = 0;
		a.send({ type: "send", id: "g2", text: "achei", at: AT });
		await a.next((m) => m.type === "ok" && m.id === "g2");
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(pushed[0], { text: "achei", devices: [biaDevice] });
		await core.harness.waitForIdle(BG);
		a.close();
	});

	it("shows the group's instructions to everyone, and lets anyone change them", async () => {
		const a = await Client.connect(gateway.port, ana, server.publicKey, { v: 1 });
		const b = await Client.connect(gateway.port, bia, server.publicKey, { v: 1 });
		await a.next((m) => m.type === "answering" && m.on === false);
		assert.ok(!a.inbox.some((m) => m.type === "instructions"), "nothing to show before someone writes it");
		a.send({ type: "instructions", version: 0, text: " Seja breve. " });
		for (const c of [a, b]) {
			const now = await c.next((m) => m.type === "instructions");
			assert.deepEqual([now.version, now.text, now.person], [1, "Seja breve.", await idOf("Ana")]);
			assert.match(String(now.at), /Z$/);
		}
		for (const text of [undefined, 7, "x".repeat(8_001)]) {
			a.send({ type: "instructions", version: 1, text });
			assert.equal((await a.next((m) => m.type === "error")).error, "instructions");
		}
		// The same edit again, after a drop: nothing to save nor to join.
		a.send({ type: "instructions", version: 0, text: "Seja breve." });
		a.send({ type: "sync", after: 0 });
		await a.next((m) => m.type === "synced");
		assert.equal((await core.instructions.current())?.version, 1);
		// Bia still had the empty text open: the bot joins her edit with Ana's, and saves it as its own.
		let prompt = "";
		faux.setResponses([
			(context) => {
				prompt = JSON.stringify(context.messages);
				return fauxAssistantMessage(" Seja breve e use emojis. ");
			},
		]);
		b.send({ type: "instructions", version: 0, text: "Use emojis." });
		for (const c of [a, b]) {
			const now = await c.next((m) => m.type === "instructions");
			assert.deepEqual([now.version, now.text, now.person], [2, "Seja breve e use emojis.", "bot"]);
		}
		assert.match(prompt, /<partida>\\n\\n<\/partida>.*<salva_primeiro>\\nSeja breve\.\\n.*<chegou_por_ultimo>\\nUse emojis\.\\n/);
		const measured = await chatlog.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM obs_requests WHERE purpose = 'instructions'");
		assert.equal(measured?.n, 1);
		// When the model fails, the old answer: a conflict, and nothing saved.
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "fora do ar" })]);
		b.send({ type: "instructions", version: 1, text: "Fale em inglês." });
		assert.equal((await b.next((m) => m.type === "error")).error, "conflict");
		b.close();
		const again = await Client.connect(gateway.port, bia, server.publicKey, { v: 1 });
		assert.equal((await again.next((m) => m.type === "instructions")).text, "Seja breve e use emojis.");
		again.close();
		a.close();
	});

	it("lets a person change name, and pair another device as the same person", async () => {
		const a = await Client.connect(gateway.port, ana, server.publicKey, { v: 1 });
		const b = await Client.connect(gateway.port, bia, server.publicKey, { v: 1 });
		for (const c of [a, b]) await c.next((m) => m.type === "people");
		const anaId = await idOf("Ana");
		for (const name of ["bia", "", 7]) {
			a.send({ type: "name", name });
			assert.equal((await a.next((m) => m.type === "error")).error, "name");
		}
		a.send({ type: "name", name: "Ana Paula" });
		for (const c of [a, b])
			assert.deepEqual(((await c.next((m) => m.type === "people")).people as unknown[])[0], { id: anaId, name: "Ana Paula" });

		// A new phone: `bot pair "Ana Paula"` makes a code for her, and the name typed there is hers from then on.
		const phone = generateKeyPair();
		const code = await chatlog.createPairingCode(Number(anaId));
		const p = await Client.connect(gateway.port, phone, server.publicKey, { v: 1, pair: code, name: "Ana" });
		assert.equal(p.hello.person, anaId);
		for (const c of [a, b, p])
			assert.deepEqual(((await c.next((m) => m.type === "people")).people as unknown[])[0], { id: anaId, name: "Ana" });
		// Old messages are hers, under the name she has now.
		p.send({ type: "sync", after: 0 });
		assert.equal((await p.next((m) => m.type === "msg" && m.id === "a1")).author, anaId);
		// The bot knows both changes, so the old name in its memory is still her.
		let prompt = "";
		faux.setResponses([
			(context) => {
				prompt = JSON.stringify(context.messages);
				return fauxAssistantMessage("Lembro, Ana.");
			},
		]);
		p.send({ type: "send", id: "n1", text: "lembra de mim?", at: AT });
		await p.next((m) => m.type === "msg" && m.text === "Lembro, Ana.");
		assert.match(
			prompt,
			/\(aviso do sistema\) Ana agora se chama Ana Paula\..*\(aviso do sistema\) Ana Paula agora se chama Ana\..*\[Ana · [^\]]*\] lembra de mim\?/,
		);
		await core.harness.waitForIdle(BG);
		await chatlog.revokeDevice((await deviceOf(phone)).id);
		for (const c of [a, b, p]) c.close();
	});

	it("tells the app how much of the plan is used, on change and on connect", async () => {
		const a = await Client.connect(gateway.port, ana, server.publicKey, { v: 1 });
		const limits = {
			plan: "plus",
			shortPercent: 3,
			shortMinutes: 300,
			shortResetAt: 1_200_000,
			longPercent: 9,
			longMinutes: 10080,
			longResetAt: 9_000_000,
		};
		const windows = [
			{ minutes: 300, percent: 3, resetAt: "1970-01-01T00:20:00.000Z" },
			{ minutes: 10080, percent: 9, resetAt: "1970-01-01T02:30:00.000Z" },
		];
		await core.obs.limits(limits);
		const live = await a.next((m) => m.type === "plan");
		assert.equal(live.name, "plus");
		assert.deepEqual(live.windows, windows);
		// The same numbers again are not news.
		await core.obs.limits({ ...limits, shortResetAt: 1_201_000 });
		a.send({ type: "sync", after: 2 ** 40 });
		await a.next((m) => m.type === "synced");
		assert.ok(!a.inbox.some((m) => m.type === "plan"));
		a.close();
		const b = await Client.connect(gateway.port, ana, server.publicKey, { v: 1 });
		assert.deepEqual((await b.next((m) => m.type === "plan")).windows, windows);
		b.close();
	});

	it("keeps the offset a message was written in, and refuses one without", async () => {
		const c = await Client.connect(gateway.port, ana, server.publicKey, { v: 1 });
		for (const at of [undefined, 1_766_194_215_123, "2026-12-19T22:30", "ontem"]) {
			c.send({ type: "send", id: "o1", text: "que horas são?", at });
			assert.equal((await c.next((m) => m.type === "error")).error, "at");
		}
		faux.setResponses([fauxAssistantMessage("22h30.")]);
		c.send({ type: "send", id: "o1", text: "que horas são?", at: AT });
		await c.next((m) => m.type === "ok");
		const answer = await c.next((m) => m.type === "msg");
		assert.match(String(answer.ts), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		const stored = await chatlog.message("o1");
		assert.equal(stored?.utc_offset, -180);
		assert.ok(Math.abs(stored.ts - Date.now()) < 10_000, "the VM's clock orders the messages");
		c.close();
	});

	it("lets anyone name the bot, for everyone, for the model and for the notifications", async () => {
		const a = await Client.connect(gateway.port, ana, server.publicKey, { v: 1 });
		const b = await Client.connect(gateway.port, bia, server.publicKey, { v: 1 });
		const bot = async (c: Client) =>
			((await c.next((m) => m.type === "people")).people as { id: string; name: string }[]).find((p) => p.id === "bot")?.name;
		for (const c of [a, b]) assert.equal(await bot(c), "Bot");
		// The model tells people apart by name: the bot's is not a person's, nor a person's the bot's.
		for (const name of ["bia", " ", 7, "x".repeat(33)]) {
			a.send({ type: "bot_name", name });
			assert.equal((await a.next((m) => m.type === "error")).error, "bot_name");
		}
		a.send({ type: "bot_name", name: " Jarvis " });
		for (const c of [a, b]) assert.equal(await bot(c), "Jarvis");
		b.send({ type: "name", name: "jarvis" });
		assert.equal((await b.next((m) => m.type === "error")).error, "name");
		assert.equal(await chatlog.authorName("bot"), "Jarvis");
		let prompt = "";
		faux.setResponses([
			(context) => {
				prompt = JSON.stringify(context);
				return fauxAssistantMessage("Jarvis, às ordens.");
			},
		]);
		a.send({ type: "send", id: "j1", text: "qual é o seu nome?", at: AT });
		await a.next((m) => m.type === "msg" && m.text === "Jarvis, às ordens.");
		assert.match(prompt, /Você é Jarvis, o assistente/);
		await core.harness.waitForIdle(BG);
		a.send({ type: "bot_name", name: "Bot" });
		for (const c of [a, b]) assert.equal(await bot(c), "Bot");
		a.close();
		b.close();
	});

	it("survives any message a paired device can send", async () => {
		const open = await Gateway.start({ core, chatlog, key: server, port: 0, limits: { burst: 100_000 }, report: () => {} });
		const c = await Client.connect(open.port, ana, server.publicKey, { v: 1 });
		let round = 0;
		const type = fc.constantFrom("ack", "sync", "instructions", "name", "bot_name", "push", "send", "upload", "download", "?", "__proto__");
		const field = fc.oneof(fc.jsonValue(), fc.constantFrom("", -1, 2 ** 53));
		// No valid `send` here: it would ask the bot for an answer.
		const message = fc.record(
			// No valid `name` either: the tests after this one know Ana by hers.
			{
				type,
				id: field,
				version: field,
				seq: field,
				after: field,
				token: field,
				text: fc.constantFrom("", " ", null, 7),
				name: fc.constantFrom("", " ", null, 7, "Bot", "x".repeat(33)),
			},
			{ requiredKeys: [] },
		);
		try {
			await fc.assert(
				fc.asyncProperty(fc.oneof(message, fc.jsonValue()), async (value) => {
					c.ws.send(c.transport.send.encrypt(EMPTY, Buffer.from(JSON.stringify(value))));
					const after = 2 ** 40 + ++round;
					c.send({ type: "sync", after });
					await c.next((m) => m.type === "synced" && m.seq === after, 2_000);
				}),
				{ numRuns: 200 },
			);
		} finally {
			c.close();
			await open.close();
		}
	});

	it("takes files in parts, keeps them for the chat, shows photos to the bot and lets anyone download them", async () => {
		const a = await Client.connect(gateway.port, ana, server.publicKey, { v: 1 });
		const b = await Client.connect(gateway.port, bia, server.publicKey, { v: 1 });
		const png = Buffer.from(PNG, "base64");
		const note = Buffer.from("x".repeat(40_000));
		const upload = (c: Client, id: string, name: string, mime: string, bytes: Buffer, offset: number, end: number) =>
			c.send({ type: "upload", id, name, mime, size: bytes.length, offset, data: bytes.subarray(offset, end).toString("base64") });
		const uploaded = async (c: Client, id: string) =>
			(await c.next((m) => (m.type === "uploaded" || m.type === "error") && m.id === id)).size;

		// Parts in a row, one that does not start where the bytes end (as after a reconnect), and the rest.
		upload(a, "f1", "nota.txt", "text/plain", note, 0, 32_768);
		upload(a, "f1", "nota.txt", "text/plain", note, 0, 100);
		assert.equal(await uploaded(a, "f1"), 32_768);
		assert.equal(await uploaded(a, "f1"), 32_768);
		upload(a, "f1", "nota.txt", "text/plain", note, 32_768, note.length);
		assert.equal(await uploaded(a, "f1"), note.length);
		upload(a, "f2", "../.foto.png", "image/png", png, 0, png.length);
		assert.equal(await uploaded(a, "f2"), png.length);
		// Too big, a part bigger than a frame holds, and someone else's file.
		for (const [id, size, data] of [
			["g1", 26 * 1024 * 1024, "eA=="],
			["g2", 40_000, note.toString("base64")],
		] as const) {
			a.send({ type: "upload", id, name: "x", mime: "text/plain", size, offset: 0, data });
			assert.equal((await a.next((m) => m.type === "error" && m.id === id)).error, "upload");
		}
		upload(b, "f1", "nota.txt", "text/plain", note, note.length, note.length);
		assert.equal((await b.next((m) => m.type === "error" && m.id === "f1")).error, "upload");
		// An id names a folder: nothing that leaves it.
		a.send({ type: "upload", id: "../noise", name: "x", mime: "text/plain", size: 1, offset: 0, data: "eA==" });
		assert.equal((await a.next((m) => m.type === "error")).error, "upload");
		// An incomplete upload, or one that does not exist, is not sent.
		upload(a, "f3", "meia.txt", "text/plain", note, 0, 10);
		await uploaded(a, "f3");
		for (const files of [["f3"], ["nada"], ["f1", "f1"]]) {
			a.send({ type: "send", id: "s0", text: "", at: AT, files });
			assert.equal((await a.next((m) => m.type === "error" && m.id === "s0")).error, "files");
		}

		let prompt = "";
		faux.setResponses([
			(context) => {
				prompt = JSON.stringify(context.messages);
				return fauxAssistantMessage("Que foto bonita.");
			},
		]);
		a.send({ type: "send", id: "s1", text: "", at: AT, files: ["f1", "f2"] });
		const ok = await a.next((m) => m.type === "ok" && m.id === "s1");
		const shown = await b.next((m) => m.type === "msg" && m.id === "s1");
		assert.deepEqual(shown.files, [
			{ id: "f1", name: "nota.txt", mime: "text/plain", size: note.length },
			{ id: "f2", name: "_.foto.png", mime: "image/png", size: png.length },
		]);
		await b.next((m) => m.type === "msg" && m.text === "Que foto bonita.");
		// The bot's file tools read them through the folder's group, and cannot change them.
		const kept = join(dir, "chat-files");
		assert.deepEqual(await readFile(join(kept, "f1", "nota.txt")), note);
		assert.equal((await stat(join(kept, "f2", "_.foto.png"))).mode & 0o777, 0o640);
		assert.equal((await stat(join(kept, "f2"))).mode & 0o777, 0o750);
		assert.match(prompt, /\(anexo: [^)]*chat-files\/f1\/nota\.txt\)\\n\(anexo: [^)]*chat-files\/f2\/_\.foto\.png\)/);
		assert.ok(prompt.includes(`"type":"image","data":"${PNG}"`), "the photo goes to the model as an image");
		// A resend is the same message; a sent file is not sent again.
		a.send({ type: "send", id: "s1", text: "", at: AT, files: ["f1", "f2"] });
		assert.equal((await a.next((m) => m.type === "ok" && m.id === "s1")).seq, ok.seq);
		a.send({ type: "send", id: "s2", text: "de novo", at: AT, files: ["f1"] });
		assert.equal((await a.next((m) => m.type === "error" && m.id === "s2")).error, "files");
		// Bia downloads in parts.
		const parts: Buffer[] = [];
		for (let offset = 0; offset < note.length; ) {
			b.send({ type: "download", id: "f1", offset });
			const part = await b.next((m) => m.type === "part" && m.offset === offset);
			assert.equal(part.size, note.length);
			parts.push(Buffer.from(String(part.data), "base64"));
			offset += parts.at(-1)!.length;
		}
		assert.deepEqual(Buffer.concat(parts), note);
		// Only files in a message: not an upload still in parts, nor what does not exist.
		for (const id of ["f3", "nada"]) {
			b.send({ type: "download", id, offset: 0 });
			assert.equal((await b.next((m) => m.type === "error" && m.id === id)).error, "file");
		}
		await core.harness.waitForIdle(BG);
		a.close();
		b.close();
	});

	it("closes a revoked device", async () => {
		await chatlog.revokeDevice((await deviceOf(bia)).id);
		const b = await Client.connect(gateway.port, bia, server.publicKey, { v: 1 });
		assert.equal(b.hello.error, "unknown_device");
	});
});
