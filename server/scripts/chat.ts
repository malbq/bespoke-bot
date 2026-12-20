// A terminal chat client, to test the bot before the app exists. It speaks the app's protocol (Noise IK over
// WebSocket) and keeps a device key per person beside the database, so it has to be paired like any device.
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.ts";
import { loadKey } from "../src/keys.ts";
import { Initiator, type Transport } from "../src/noise.ts";
import type { ClientMessage, Hello, ServerMessage, Welcome } from "../src/protocol.ts";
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
let me = person;
let closing = false;
/** Of the instructions as last shown. */
let version = 0;
/** The log up to now, until it is all here: only its end is shown. */
let backlog: string[] | undefined = [];
const sent = new Set<string>();

const send = (value: ClientMessage) => {
	if (transport) ws.send(transport.send.encrypt(EMPTY, Buffer.from(JSON.stringify(value))));
};
function print(line: string) {
	process.stdout.write("\r\x1b[K");
	console.log(line);
	if (!closing) input.prompt(true);
}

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
		print(`conectado como ${me}. /instrucoes <texto> muda as instruções do bot, /sair sai.`);
		send({ type: "sync", after: 0 });
		return;
	}
	const m = JSON.parse(transport.receive.decrypt(EMPTY, frame).toString()) as ServerMessage;
	if (m.type === "msg") {
		const time = new Date(m.ts).toLocaleTimeString("pt-BR", { timeStyle: "short" });
		const line = `[${time}] ${m.author}: ${m.text}`;
		if (backlog) backlog.push(line);
		// What was typed here is already on the screen.
		else if (!sent.has(m.id)) print(line);
		send({ type: "ack", seq: m.seq });
	} else if (m.type === "synced") {
		if (m.more) return send({ type: "sync", after: m.seq });
		for (const line of backlog?.slice(-20) ?? []) print(line);
		backlog = undefined;
	} else if (m.type === "answering") {
		if (m.on) print("(o bot está respondendo)");
	} else if (m.type === "instructions") {
		version = m.version;
		print(`(instruções, por ${m.person}: ${m.text || "nenhuma"})`);
	} else if (m.type === "error") print(`erro: ${m.error}`);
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
	if (text.startsWith("/instrucoes")) send({ type: "instructions", version, text: text.slice(11) });
	else if (text !== "") {
		const id = crypto.randomUUID();
		sent.add(id);
		send({ type: "send", id, text, at: formatTime(Date.now(), -new Date().getTimezoneOffset()) });
	}
	input.prompt();
});
input.on("close", () => {
	closing = true;
	ws.close();
});
