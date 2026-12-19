// A terminal chat client, to test the bot before the app exists. It speaks the app's protocol (Noise IK over
// WebSocket) and keeps a device key per person beside the database, so it has to be paired like any device.
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { WebSocket } from "ws";
import { DEFAULT_CHAT } from "../src/chatlog.ts";
import { loadConfig } from "../src/config.ts";
import { loadKey } from "../src/keys.ts";
import { Initiator, type Transport } from "../src/noise.ts";
import type { ChatInfo, ClientMessage, Hello, ServerMessage, Welcome } from "../src/protocol.ts";
import { formatTime } from "../src/time.ts";

const EMPTY = Buffer.alloc(0);
const [person, pair] = process.argv.slice(2);
if (!person || !/^[\p{L}\p{N}_-]+$/u.test(person)) {
	console.error("uso: npm run chat -- <pessoa> [código de pareamento, só na primeira vez]");
	process.exit(2);
}

const config = loadConfig();
const server = loadKey(config.keyPath, false).publicKey;
const device = loadKey(join(dirname(config.dbPath), `chat-${person.toLowerCase()}.key`), true);
const initiator = new Initiator(device, server);
// BOT_URL reaches the service from outside, through the tunnel.
const ws = new WebSocket(process.env.BOT_URL || `ws://${config.listen.host}:${config.listen.port}`);
const input = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });

let transport: Transport | undefined;
let chat = DEFAULT_CHAT;
let me = person;
let closing = false;
const sent = new Set<string>();

const send = (value: ClientMessage) => {
	if (transport) ws.send(transport.send.encrypt(EMPTY, Buffer.from(JSON.stringify(value))));
};
function print(line: string) {
	process.stdout.write("\r\x1b[K");
	console.log(line);
	if (!closing) input.prompt(true);
}
const listChats = (chats: ChatInfo[]) => print(`chats: ${chats.map((c) => `${c.id} (${c.title})`).join(", ")}`);

ws.on("open", () => {
	const hello: Hello = { v: 1, label: "terminal", ...(pair ? { pair } : {}) };
	ws.send(initiator.writeMessage1(Buffer.from(JSON.stringify(hello))));
});
ws.on("message", (data) => {
	const frame = data as Buffer;
	if (!transport) {
		const second = initiator.readMessage2(frame);
		const hello = JSON.parse(second.payload.toString()) as Welcome;
		if (!hello.ok) {
			const hint = hello.error === "unknown_device" ? ` (rode "bot pair ${person}" e passe o código)` : "";
			console.error(`recusado: ${hello.error}${hint}`);
			process.exitCode = 1;
			return;
		}
		transport = second.transport;
		me = hello.person;
		print(`conectado como ${me}. /chat <id> troca de chat, /sair sai.`);
		listChats(hello.chats);
		send({ type: "sync", after: Math.max(0, hello.lastSeq - 20) });
		return;
	}
	const m = JSON.parse(transport.receive.decrypt(EMPTY, frame).toString()) as ServerMessage;
	if (m.type === "msg") {
		// What was typed here is already on the screen.
		if (!sent.has(m.id)) {
			const time = new Date(m.ts).toLocaleTimeString("pt-BR", { timeStyle: "short" });
			print(`[${m.chat} ${time}] ${m.author}: ${m.text}`);
		}
		send({ type: "ack", seq: m.seq });
	} else if (m.type === "synced" && m.more) send({ type: "sync", after: m.seq });
	else if (m.type === "chats") listChats(m.chats);
	else if (m.type === "error") print(`erro: ${m.error}`);
});
ws.on("error", (error) => {
	console.error(`sem conexão com o serviço: ${error.message || (error as NodeJS.ErrnoException).code}`);
	process.exitCode = 1;
});
ws.on("close", () => {
	if (!closing) console.error("conexão fechada");
	closing = true;
	input.close();
});

input.on("line", (line) => {
	const text = line.trim();
	if (text === "/sair") return input.close();
	if (text.startsWith("/chat ")) chat = text.slice(6).trim();
	else if (text !== "") {
		const id = crypto.randomUUID();
		sent.add(id);
		send({ type: "send", id, chat, text, at: formatTime(Date.now(), -new Date().getTimezoneOffset()) });
	}
	input.prompt();
});
input.on("close", () => {
	closing = true;
	ws.close();
});
