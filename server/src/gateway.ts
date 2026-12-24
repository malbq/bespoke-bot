// The app's door: WebSocket on 127.0.0.1 (cloudflared points here), every binary frame one Noise message.
// The messages are in protocol.ts. A known key enters; an unknown one only with a valid pairing code.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream/promises";
import { WebSocket, WebSocketServer } from "ws";
import { FILE_ID, MESSAGE_FILES, PART_BYTES } from "./attachments.ts";
import { BOT, type ChatLog, type ChatMessage, type Device } from "./chatlog.ts";
import type { Core } from "./core.ts";
import { isDownload } from "./download.ts";
import { INSTRUCTIONS_CHARS, type InstructionsVersion } from "./instructions.ts";
import type { Report } from "./memory/compactor.ts";
import { type KeyPair, MAX_MESSAGE, NoiseError, Responder, type Transport } from "./noise.ts";
import type { ClientMessage, Hello, Instant, ServerMessage, Welcome } from "./protocol.ts";
import { offsetOf } from "./time.ts";

type GatewayOptions = {
	core: Core;
	chatlog: ChatLog;
	key: KeyPair;
	host?: string;
	port?: number;
	/** The app's installer, for who has a link to it (`bot app`). */
	app?: string;
	/**
	 * Called for a message with the devices it has not reached (push.ts): at once for the ones without a connection,
	 * and after `ackMs` for the ones that have one but did not confirm the message, since a phone that lost its signal or
	 * froze the app looks connected for a while.
	 */
	push?: (message: ChatMessage, devices: Device[]) => void;
	report?: Report;
	limits?: Partial<Limits>;
};

type Limits = {
	textChars: number;
	/** Frames a connection may send in a burst, refilled at `ratePerSecond`. */
	burst: number;
	ratePerSecond: number;
	handshakeMs: number;
	heartbeatMs: number;
	/** How long a connected device has to confirm a message before it goes by push. */
	ackMs: number;
	/** Failed pairings per minute, for all connections together: the codes are 8 digits. */
	pairFailuresPerMinute: number;
};

const DEFAULT_LIMITS: Limits = {
	textChars: 16_000,
	burst: 30,
	ratePerSecond: 5,
	handshakeMs: 10_000,
	heartbeatMs: 30_000,
	ackMs: 10_000,
	pairFailuresPerMinute: 10,
};
const SYNC_PAGE = 200;
const EMPTY = Buffer.alloc(0);
/** Room for the JSON around a message's text inside one Noise frame (65535 bytes with the tag). */
const FRAME_PAYLOAD = MAX_MESSAGE - 16;

type Session = {
	ws: WebSocket;
	device: Device;
	transport: Transport;
	tokens: number;
	refilledAt: number;
	alive: boolean;
};

/** What came over the wire claims to be a `T`; every field is checked before use. */
type Untrusted<T> = { [K in T extends unknown ? keyof T : never]?: unknown };

const str = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);
/** A file id: it names a folder of the chat's files, so it cannot leave it. */
const fileOf = (v: unknown) => (typeof v === "string" && FILE_ID.test(v) ? v : undefined);
const seqOf = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined);

export class Gateway {
	readonly #options: GatewayOptions;
	readonly #limits: Limits;
	readonly #http: Server;
	readonly #wss: WebSocketServer;
	readonly #sessions = new Set<Session>();
	readonly #report: Report;
	#pairFailures: number[] = [];
	#heartbeat: NodeJS.Timeout;
	readonly #ackTimers = new Set<NodeJS.Timeout>();
	#unsubscribe: (() => void)[];

	private constructor(options: GatewayOptions, http: Server, wss: WebSocketServer) {
		this.#options = options;
		this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
		this.#report = options.report ?? ((message, error) => console.error(message, error ?? ""));
		this.#http = http;
		this.#wss = wss;
		http.on("request", (request, response) => void this.#download(request, response));
		wss.on("connection", (ws, request) => this.#accept(ws, request));
		const { core } = options;
		this.#unsubscribe = [
			core.onMessage((message) => this.#deliver(message)),
			core.onAnswering((on) => this.#broadcast({ type: "answering", on })),
			core.instructions.onChange((instructions) => this.#broadcast(wireInstructions(instructions))),
			core.obs.onLimits(() => void this.#sendPlan(this.#sessions)),
		];
		this.#heartbeat = setInterval(() => void this.#tick(), this.#limits.heartbeatMs);
		this.#heartbeat.unref();
	}

	static start(options: GatewayOptions): Promise<Gateway> {
		return new Promise((resolve, reject) => {
			const http = createServer();
			const wss = new WebSocketServer({ server: http, maxPayload: MAX_MESSAGE, perMessageDeflate: false });
			http.once("error", reject);
			http.listen(options.port ?? 8787, options.host ?? "127.0.0.1", () => {
				http.off("error", reject);
				resolve(new Gateway(options, http, wss));
			});
		});
	}

	get port(): number {
		return (this.#http.address() as AddressInfo | null)?.port ?? 0;
	}

	/** The only thing served besides the WebSocket: the installer, with a link that still works. */
	async #download(request: IncomingMessage, response: ServerResponse) {
		const { app, key } = this.#options;
		const size = app !== undefined && isDownload(request.url ?? "", key) ? (await stat(app).catch(() => undefined))?.size : undefined;
		if (app === undefined || size === undefined || request.method !== "GET") return void response.writeHead(404).end();
		response.writeHead(200, {
			"content-type": "application/vnd.android.package-archive",
			"content-disposition": 'attachment; filename="bot.apk"',
			"content-length": size,
			"cache-control": "no-store",
		});
		// Who hangs up in the middle asks again.
		await pipeline(createReadStream(app), response).catch(() => undefined);
	}

	async close(): Promise<void> {
		clearInterval(this.#heartbeat);
		for (const timer of this.#ackTimers) clearTimeout(timer);
		for (const unsubscribe of this.#unsubscribe) unsubscribe();
		for (const session of this.#sessions) session.ws.close(1001, "server going away");
		await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
		this.#http.closeAllConnections();
		await new Promise<void>((resolve) => this.#http.close(() => resolve()));
	}

	#accept(ws: WebSocket, request: IncomingMessage) {
		const remote = String(request.headers["cf-connecting-ip"] ?? request.socket.remoteAddress ?? "?");
		const timer = setTimeout(() => ws.close(4000, "handshake timeout"), this.#limits.handshakeMs);
		let session: Session | undefined;
		let busy: Promise<void> = Promise.resolve();
		ws.on("message", (data, isBinary) => {
			// One frame at a time per connection: the Noise nonces and the order of the replies depend on it.
			busy = busy.then(async () => {
				// Frames that arrived before a close still count (an ack sent just before the app hangs up).
				if (!isBinary) return ws.close(4002, "binary frames only");
				const frame = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
				try {
					if (session === undefined) {
						clearTimeout(timer);
						session = await this.#handshake(ws, frame, remote);
						if (session !== undefined) {
							this.#sessions.add(session);
							await this.#greet(session);
						}
					} else {
						await this.#frame(session, frame);
					}
				} catch (error) {
					if (error instanceof NoiseError) ws.close(4003, "bad frame");
					else {
						this.#report(`gateway: ${remote}`, error);
						ws.close(1011, "internal error");
					}
				}
			});
		});
		ws.on("pong", () => {
			if (session) session.alive = true;
		});
		ws.on("close", () => {
			clearTimeout(timer);
			if (session) this.#sessions.delete(session);
		});
		ws.on("error", () => ws.terminate());
	}

	async #handshake(ws: WebSocket, frame: Buffer, remote: string): Promise<Session | undefined> {
		const { chatlog } = this.#options;
		const responder = new Responder(this.#options.key);
		const { payload, remoteStatic } = responder.readMessage1(frame);
		let hello: Untrusted<Hello>;
		try {
			hello = JSON.parse(payload.toString("utf8")) ?? {};
		} catch {
			hello = {};
		}
		const answer = (welcome: Welcome) => responder.writeMessage2(Buffer.from(JSON.stringify(welcome)));
		const refuse = (error: Extract<Welcome, { ok: false }>["error"]) => {
			ws.send(answer({ ok: false, error }).message);
			ws.close(4001, error);
			return undefined;
		};
		if (hello.v !== 1) return refuse("version");

		let device = await chatlog.deviceByKey(remoteStatic);
		if (device === undefined) {
			const code = str(hello.pair, 16);
			if (code === undefined) return refuse("unknown_device");
			const now = Date.now();
			this.#pairFailures = this.#pairFailures.filter((t) => now - t < 60_000);
			if (this.#pairFailures.length >= this.#limits.pairFailuresPerMinute) return refuse("try_later");
			const before = await chatlog.people();
			const paired = await chatlog.pairDevice(code, remoteStatic, typeof hello.name === "string" ? hello.name : undefined);
			if (paired === "bad_code") {
				this.#pairFailures.push(now);
				this.#report(`gateway: failed pairing from ${remote}`);
			}
			if (typeof paired === "string") return refuse(paired);
			device = paired;
			// Someone new, or a new name: the others learn it now, the new device in its greeting.
			await this.#announce(device.person, before.find((p) => p.id === paired.person)?.name);
		}
		await chatlog.touchDevice(device.id);
		const { message, transport } = answer({ ok: true, person: String(device.person), device: device.id });
		ws.send(message);
		return { ws, device, transport, tokens: this.#limits.burst, refilledAt: Date.now(), alive: true };
	}

	/** What the app shows besides the messages, as it is now. */
	async #greet(session: Session) {
		const { core } = this.#options;
		await this.#sendPeople([session]);
		this.#send(session, { type: "answering", on: core.answering });
		const instructions = await core.instructions.current();
		if (instructions !== undefined) this.#send(session, wireInstructions(instructions));
		await this.#sendPlan([session]);
	}

	#send(session: Session, value: ServerMessage) {
		if (session.ws.readyState !== WebSocket.OPEN) return;
		let json = JSON.stringify(value);
		if (Buffer.byteLength(json) > FRAME_PAYLOAD && value.type === "msg") {
			// Only a giant answer gets here; cut it rather than lose it.
			json = JSON.stringify({ ...value, text: value.text.slice(0, 15_000), cut: true } satisfies ServerMessage);
		}
		session.ws.send(session.transport.send.encrypt(EMPTY, Buffer.from(json)));
	}

	#allow(session: Session): boolean {
		const now = Date.now();
		session.tokens = Math.min(this.#limits.burst, session.tokens + ((now - session.refilledAt) / 1000) * this.#limits.ratePerSecond);
		session.refilledAt = now;
		if (session.tokens < 1) return false;
		session.tokens -= 1;
		return true;
	}

	async #frame(session: Session, frame: Buffer) {
		const plain = session.transport.receive.decrypt(EMPTY, frame);
		let msg: Untrusted<ClientMessage> | undefined;
		try {
			const value = JSON.parse(plain.toString("utf8"));
			if (typeof value === "object" && value !== null) msg = value;
		} catch {}
		// File parts come in streams, each answered, and their size is bounded: they do not count.
		if (msg?.type !== "upload" && msg?.type !== "download" && !this.#allow(session)) return session.ws.close(4008, "rate limit");
		if (msg === undefined) return this.#send(session, { type: "error", error: "json" });
		const { chatlog, core } = this.#options;
		const person = String(session.device.person);
		switch (msg.type) {
			case "send": {
				const id = str(msg.id, 64);
				const text = typeof msg.text === "string" ? msg.text.trim() : "";
				const files = msg.files === undefined ? [] : Array.isArray(msg.files) ? msg.files.map(fileOf) : [undefined];
				if (id === undefined) return this.#send(session, { type: "error", error: "id" });
				if ((text === "" && files.length === 0) || text.length > this.#limits.textChars) {
					return this.#send(session, { type: "error", id, error: "text" });
				}
				const fileIds = files.filter((f) => f !== undefined);
				if (fileIds.length < files.length || new Set(fileIds).size < files.length || files.length > MESSAGE_FILES) {
					return this.#send(session, { type: "error", id, error: "files" });
				}
				const offset = offsetOf(str(msg.at, 64) ?? "");
				if (offset === undefined) return this.#send(session, { type: "error", id, error: "at" });
				if ((await chatlog.deviceByKey(session.device.public_key)) === undefined) return session.ws.close(4001, "revoked");
				// A resend finds its message, which already carries the files.
				if (fileIds.length > 0 && (await chatlog.message(id)) === undefined) {
					if (!(await core.attachments?.ready(session.device.person, fileIds)))
						return this.#send(session, { type: "error", id, error: "files" });
				}
				const { message, created } = await chatlog.append({ id, author: person, text, ts: Date.now(), utc_offset: offset }, fileIds);
				if (message.author !== person) return this.#send(session, { type: "error", id, error: "id" });
				this.#send(session, { type: "ok", id, seq: message.seq });
				if (!created) return;
				this.#deliver(message, session);
				// Errors leave the message unsubmitted; `recover()` hands it over at the next start.
				core.receive(message).catch((error) => this.#report(`gateway: receive ${id}`, error));
				return;
			}
			case "upload": {
				const id = fileOf(msg.id);
				const data = typeof msg.data === "string" ? Buffer.from(msg.data, "base64") : undefined;
				const mime = typeof msg.mime === "string" && /^[\w.+-]{1,60}\/[\w.+-]{1,60}$/.test(msg.mime) ? msg.mime : undefined;
				const name = str(msg.name, 255);
				const size = seqOf(msg.size);
				const offset = seqOf(msg.offset);
				const fine = id && data && data.length <= PART_BYTES && mime && name && size !== undefined && offset !== undefined;
				const held = fine ? await core.attachments?.upload(session.device.person, { id, name, mime, size, offset, data }) : undefined;
				if (held === undefined) return this.#send(session, { type: "error", ...(id ? { id } : {}), error: "upload" });
				return this.#send(session, { type: "uploaded", id: id as string, size: held });
			}
			case "download": {
				const id = fileOf(msg.id);
				const offset = seqOf(msg.offset);
				const got = id && offset !== undefined ? await core.attachments?.part(id, offset) : undefined;
				if (got === undefined) return this.#send(session, { type: "error", ...(id ? { id } : {}), error: "file" });
				return this.#send(session, {
					type: "part",
					id: got.file.id,
					offset: offset as number,
					size: got.file.size,
					data: got.data.toString("base64"),
				});
			}
			case "ack": {
				const seq = seqOf(msg.seq);
				if (seq !== undefined) await chatlog.ack(session.device.id, seq);
				return;
			}
			case "sync":
				return this.#sync(session, seqOf(msg.after) ?? 0);
			case "instructions": {
				const { text } = msg;
				const version = seqOf(msg.version);
				if (typeof text !== "string" || text.length > INSTRUCTIONS_CHARS || version === undefined) {
					return this.#send(session, { type: "error", error: "instructions" });
				}
				// The new version goes to every session, this one included.
				const result = await core.instructions.editFrom(person, Date.now(), version, text);
				if (result === "conflict") this.#send(session, { type: "error", error: "conflict" });
				return;
			}
			case "name": {
				const old = (await chatlog.person(session.device.person))?.name;
				const renamed = typeof msg.name === "string" && (await chatlog.rename(session.device.person, msg.name));
				if (!renamed) return this.#send(session, { type: "error", error: "name" });
				return this.#announce(session.device.person, old);
			}
			case "bot_name": {
				const renamed = typeof msg.name === "string" && (await chatlog.renameBot(msg.name));
				if (!renamed) return this.#send(session, { type: "error", error: "bot_name" });
				return this.#sendPeople(this.#sessions);
			}
			case "push": {
				const token = msg.token === null ? null : str(msg.token, 4096);
				if (token !== undefined) await chatlog.setFcmToken(session.device.id, token);
				return;
			}
			default:
				return this.#send(session, { type: "error", error: "type" });
		}
	}

	async #sync(session: Session, after: number) {
		const rows = await this.#options.chatlog.since(after, SYNC_PAGE);
		for (const row of rows) this.#send(session, wire(row));
		this.#send(session, { type: "synced", seq: rows.at(-1)?.seq ?? after, more: rows.length === SYNC_PAGE });
	}

	#broadcast(value: ServerMessage, except?: Session) {
		for (const session of this.#sessions) if (session !== except) this.#send(session, value);
	}

	/** Sends a message to every open session except `from`, and pushes it to the devices it does not reach. */
	#deliver(message: ChatMessage, from?: Session) {
		this.#broadcast(wire(message), from);
		if (this.#options.push === undefined) return;
		const connected = new Set([...this.#sessions].map((session) => session.device.id));
		this.#push(message, (device) => !connected.has(device.id));
		const timer = setTimeout(() => {
			this.#ackTimers.delete(timer);
			this.#push(message, (device) => connected.has(device.id) && device.acked_seq < message.seq);
		}, this.#limits.ackMs);
		this.#ackTimers.add(timer);
	}

	#push(message: ChatMessage, missed: (device: Device) => boolean) {
		this.#options.chatlog
			.devices()
			.then((all) => {
				const devices = all.filter((d) => d.revoked_at === null && String(d.person) !== message.author && missed(d));
				if (devices.length > 0) this.#options.push?.(message, devices);
			})
			.catch((error) => this.#report("gateway: push", error));
	}

	/** After someone joined or renamed: the new list to every session, and a rename to the bot. */
	async #announce(person: number, oldName: string | undefined) {
		const now = (await this.#options.chatlog.person(person))?.name;
		if (oldName !== undefined && now !== undefined && now !== oldName) {
			await this.#options.core.renamed(oldName, now).catch((error) => this.#report("gateway: rename", error));
		}
		await this.#sendPeople(this.#sessions);
	}

	async #sendPeople(sessions: Iterable<Session>) {
		try {
			const { chatlog } = this.#options;
			const people = (await chatlog.people()).map((p) => ({ id: String(p.id), name: p.name }));
			people.push({ id: BOT, name: await chatlog.botName() });
			for (const session of sessions) this.#send(session, { type: "people", people });
		} catch (error) {
			this.#report("gateway: people", error);
		}
	}

	async #sendPlan(sessions: Iterable<Session>) {
		try {
			const l = await this.#options.core.obs.lastLimits();
			if (l === undefined) return;
			const windows = [
				{ minutes: l.short_minutes, percent: l.short_percent, resetAt: iso(l.short_reset_at) },
				{ minutes: l.long_minutes, percent: l.long_percent, resetAt: iso(l.long_reset_at) },
			];
			for (const session of sessions) this.#send(session, { type: "plan", at: iso(l.ts), name: l.plan, windows });
		} catch (error) {
			this.#report("gateway: plan", error);
		}
	}

	/** Drops dead connections and the ones whose device was revoked (the CLI is another process). */
	async #tick() {
		for (const session of this.#sessions) {
			if (!session.alive) {
				session.ws.terminate();
				continue;
			}
			session.alive = false;
			session.ws.ping();
			try {
				if ((await this.#options.chatlog.deviceByKey(session.device.public_key)) === undefined) session.ws.close(4001, "revoked");
			} catch (error) {
				this.#report("gateway: tick", error);
			}
		}
	}
}

/** Times leave as text, only here. */
const iso = (ts: number): Instant => new Date(ts).toISOString();
const wire = (m: ChatMessage): ServerMessage => ({
	type: "msg",
	seq: m.seq,
	id: m.id,
	author: m.author,
	text: m.text,
	ts: iso(m.ts),
	...(m.files.length > 0 ? { files: m.files.map(({ id, name, mime, size }) => ({ id, name, mime, size })) } : {}),
});
const wireInstructions = ({ version, text, person, ts }: InstructionsVersion): ServerMessage => ({
	type: "instructions",
	version,
	text,
	person,
	at: iso(ts),
});
