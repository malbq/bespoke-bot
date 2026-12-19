// The app's door: WebSocket on 127.0.0.1 (cloudflared points here), every binary frame one Noise message.
// The messages are in protocol.ts. A known key enters; an unknown one only with a valid pairing code.
import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { BOT, type Chat, type ChatLog, type ChatMessage, DEFAULT_CHAT, type Device } from "./chatlog.ts";
import type { Core } from "./core.ts";
import type { Report } from "./memory/compactor.ts";
import { type KeyPair, MAX_MESSAGE, NoiseError, Responder, type Transport } from "./noise.ts";
import type { ChatInfo, ClientMessage, Hello, Instant, ServerMessage, Welcome } from "./protocol.ts";
import { offsetOf } from "./time.ts";

type GatewayOptions = {
	core: Core;
	chatlog: ChatLog;
	key: KeyPair;
	host?: string;
	port?: number;
	/** Called for a message with the devices that should see it but have no open connection (FCM, later). */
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
	/** Failed pairings per minute, for all connections together: the codes are 8 digits. */
	pairFailuresPerMinute: number;
};

const DEFAULT_LIMITS: Limits = {
	textChars: 16_000,
	burst: 30,
	ratePerSecond: 5,
	handshakeMs: 10_000,
	heartbeatMs: 30_000,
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
const seqOf = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined);

export class Gateway {
	readonly #options: GatewayOptions;
	readonly #limits: Limits;
	readonly #wss: WebSocketServer;
	readonly #sessions = new Set<Session>();
	readonly #report: Report;
	#pairFailures: number[] = [];
	#heartbeat: NodeJS.Timeout;
	#unsubscribe: () => void;
	#unsubscribeChats: () => void;
	#unsubscribePlan: () => void;

	private constructor(options: GatewayOptions, wss: WebSocketServer) {
		this.#options = options;
		this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
		this.#report = options.report ?? ((message, error) => console.error(message, error ?? ""));
		this.#wss = wss;
		wss.on("connection", (ws, request) => this.#accept(ws, request));
		this.#unsubscribe = options.core.onMessage((message) => this.#deliver(message));
		this.#unsubscribeChats = options.core.onChats(() => void this.#announceChats());
		this.#unsubscribePlan = options.core.obs.onLimits(() => void this.#sendPlan(this.#sessions));
		this.#heartbeat = setInterval(() => void this.#tick(), this.#limits.heartbeatMs);
		this.#heartbeat.unref();
	}

	static start(options: GatewayOptions): Promise<Gateway> {
		return new Promise((resolve, reject) => {
			const wss = new WebSocketServer({
				host: options.host ?? "127.0.0.1",
				port: options.port ?? 8787,
				maxPayload: MAX_MESSAGE,
				perMessageDeflate: false,
			});
			wss.once("error", reject);
			wss.once("listening", () => {
				wss.off("error", reject);
				resolve(new Gateway(options, wss));
			});
		});
	}

	get port(): number {
		const address = this.#wss.address();
		return typeof address === "object" && address !== null ? address.port : 0;
	}

	async close(): Promise<void> {
		clearInterval(this.#heartbeat);
		this.#unsubscribe();
		this.#unsubscribeChats();
		this.#unsubscribePlan();
		for (const session of this.#sessions) session.ws.close(1001, "server going away");
		await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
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
							await this.#sendPlan([session]);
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
			device = await chatlog.pairDevice(code, remoteStatic, str(hello.label, 64) ?? "aparelho");
			if (device === undefined) {
				this.#pairFailures.push(now);
				this.#report(`gateway: failed pairing from ${remote}`);
				return refuse("bad_code");
			}
		}
		await chatlog.touchDevice(device.id);
		const { message, transport } = answer({
			ok: true,
			person: device.person,
			device: device.id,
			lastSeq: await chatlog.lastSeq(),
			chats: await this.#chatsFor(device.person),
		});
		ws.send(message);
		const session: Session = {
			ws,
			device,
			transport,
			tokens: this.#limits.burst,
			refilledAt: Date.now(),
			alive: true,
		};
		const after = seqOf(hello.after);
		if (after !== undefined) await this.#sync(session, after);
		return session;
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
		if (!this.#allow(session)) return session.ws.close(4008, "rate limit");
		let msg: Untrusted<ClientMessage>;
		try {
			msg = JSON.parse(plain.toString("utf8"));
			if (typeof msg !== "object" || msg === null) throw new Error("not an object");
		} catch {
			return this.#send(session, { type: "error", error: "json" });
		}
		const { chatlog, core } = this.#options;
		const person = session.device.person;
		switch (msg.type) {
			case "send": {
				const id = str(msg.id, 64);
				const chatId = msg.chat === undefined ? DEFAULT_CHAT : str(msg.chat, 64);
				const text = typeof msg.text === "string" ? msg.text.trim() : "";
				if (id === undefined) return this.#send(session, { type: "error", error: "id" });
				const chat = chatId === undefined ? undefined : await chatlog.chat(chatId);
				if (!chatlog.canRead(person, chat)) return this.#send(session, { type: "error", id, error: "chat" });
				if (text === "" || text.length > this.#limits.textChars) return this.#send(session, { type: "error", id, error: "text" });
				const offset = offsetOf(str(msg.at, 64) ?? "");
				if (offset === undefined) return this.#send(session, { type: "error", id, error: "at" });
				if ((await chatlog.deviceByKey(session.device.public_key)) === undefined) return session.ws.close(4001, "revoked");
				const { message, created } = await chatlog.append({
					id,
					chat: chat.id,
					entry_id: null,
					author: person,
					text,
					ts: Date.now(),
					utc_offset: offset,
				});
				if (message.author !== person || message.chat !== chat.id) return this.#send(session, { type: "error", id, error: "id" });
				this.#send(session, { type: "ok", id, seq: message.seq });
				if (!created) return;
				this.#deliver(message, session);
				this.#typing(chat.id, BOT, undefined);
				// Errors leave the message unsubmitted; `recover()` hands it over at the next start.
				core.receive(message).catch((error) => this.#report(`gateway: receive ${id}`, error));
				return;
			}
			case "ack": {
				const seq = seqOf(msg.seq);
				if (seq !== undefined) await chatlog.ack(session.device.id, seq);
				return;
			}
			case "sync":
				return this.#sync(session, seqOf(msg.after) ?? 0);
			case "ping":
				return this.#send(session, { type: "pong" });
			case "typing": {
				const chat = await chatlog.chat(msg.chat === undefined ? DEFAULT_CHAT : String(msg.chat));
				if (chatlog.canRead(person, chat)) this.#typing(chat.id, person, session);
				return;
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
		const rows = await this.#options.chatlog.since(session.device.person, after, SYNC_PAGE);
		for (const row of rows) this.#send(session, wire(row));
		this.#send(session, { type: "synced", seq: rows.at(-1)?.seq ?? after, more: rows.length === SYNC_PAGE });
	}

	/** Sends a message to every open session that reads its chat, except `from`, and asks push for the offline ones. */
	#deliver(message: ChatMessage, from?: Session) {
		void this.#options.chatlog
			.chat(message.chat)
			.then((chat) => this.#deliverTo(message, chat, from))
			.catch((error) => this.#report("gateway: deliver", error));
	}

	#deliverTo(message: ChatMessage, chat: Chat | undefined, from?: Session) {
		const { chatlog } = this.#options;
		const online = new Set<string>();
		for (const session of this.#sessions) {
			if (!chatlog.canRead(session.device.person, chat)) continue;
			online.add(session.device.id);
			if (session !== from) this.#send(session, wire(message));
		}
		if (this.#options.push === undefined) return;
		void this.#options.chatlog
			.devices()
			.then((devices) => {
				const offline = devices.filter(
					(d) => d.revoked_at === null && !online.has(d.id) && d.person !== message.author && chatlog.canRead(d.person, chat),
				);
				if (offline.length > 0) this.#options.push?.(message, offline);
			})
			.catch((error) => this.#report("gateway: push", error));
	}

	#typing(chatId: string, person: string, from: Session | undefined) {
		this.#options.chatlog
			.chat(chatId)
			.then((chat) => {
				for (const session of this.#sessions) {
					if (session !== from && this.#options.chatlog.canRead(session.device.person, chat)) {
						this.#send(session, { type: "typing", chat: chatId, person });
					}
				}
			})
			.catch((error) => this.#report("gateway: typing", error));
	}

	async #chatsFor(person: string): Promise<ChatInfo[]> {
		const { chatlog } = this.#options;
		return (await chatlog.chats())
			.filter((chat) => chatlog.canRead(person, chat))
			.map((chat) => ({ id: chat.id, title: chat.title, parent: chat.parent }));
	}

	async #announceChats() {
		try {
			for (const session of this.#sessions) {
				this.#send(session, { type: "chats", chats: await this.#chatsFor(session.device.person) });
			}
		} catch (error) {
			this.#report("gateway: chats", error);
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
	chat: m.chat,
	author: m.author,
	text: m.text,
	ts: iso(m.ts),
});
