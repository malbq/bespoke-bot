// The `bot` command, as another process over a folder of its own.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { promisify, stripVTControlCharacters } from "node:util";
import { ChatLog } from "../src/chatlog.ts";
import { FileCredentialStore } from "../src/credentials.ts";
import { openDb } from "../src/db.ts";
import { loadKey } from "../src/keys.ts";
import { generateKeyPair } from "../src/noise.ts";
import { Services } from "../src/services.ts";
import { atEnd, tempDir } from "./rig.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
/** None of this shell's settings: only these. */
const envOf = (data: string) => ({ PATH: process.env.PATH, BOT_DATA: data, BOT_PUBLIC_URL: "wss://bot.example.com" });

// Each one waits for other processes most of the time: they can wait together.
describe("the bot command", { concurrency: true }, () => {
	it("pairs people, shows and revokes their devices, and says what it does not know", async (t) => {
		const data = await tempDir(t);
		/** What it printed, or what went wrong. */
		const bot = (...args: string[]) =>
			promisify(execFile)(process.execPath, [CLI, ...args], { env: envOf(data) }).then(
				({ stdout }) => stdout,
				({ code, stdout, stderr }) => `${code}: ${stdout}${/^\s*throw .*|Error: (.*)/m.exec(stderr)?.[1] ?? stderr}`,
			);
		const db = await openDb(join(data, "bot.sqlite"));
		atEnd(t, () => db.close());
		const chatlog = new ChatLog(db);

		const [usage, help, unknown, nobody] = await Promise.all([bot(), bot("help"), bot("voar"), bot("devices")]);
		assert.equal(usage, help);
		assert.equal(unknown, `2: ${help}`);
		assert.equal(nobody, "Ninguém pareado.\n");

		const paired = await bot("pair");
		const link = new URL(/bot:\/\/pair\S+/.exec(paired)![0]);
		assert.equal(link.searchParams.get("key"), loadKey(join(data, "noise.key"), false).publicKey.toString("base64url"));
		const device = await chatlog.pairDevice(link.searchParams.get("code")!, generateKeyPair().publicKey, "Ana Paula");
		assert.ok(typeof device === "object");
		// Her second device: by name, with or without the case, or by id.
		for (const who of [["ana", "paula"], ["1"]]) {
			const code = /Código: (\S+)\./.exec(await bot("pair", ...who))![1]!;
			const again = await chatlog.pairDevice(code, generateKeyPair().publicKey, undefined);
			assert.equal(typeof again === "object" && again.person, 1);
		}
		assert.equal(await bot("revoke", device.id), "Revogado. A conexão aberta cai em até 30 s.\n");
		const [stranger, listed, again, none, bad, stats] = await Promise.all([
			bot("pair", "Bia"),
			bot("devices"),
			bot("revoke", device.id),
			bot("revoke"),
			bot("stats", "zero"),
			bot("stats"),
		]);
		assert.match(stranger, /^1: ninguém se chama Bia/);
		assert.match(
			listed,
			new RegExp(`^1  Ana Paula\n    aparelho ${device.id}  .*  revogado .*\n    aparelho .*  ativo\n    aparelho .*  ativo\n$`),
		);
		assert.equal(again, "Nenhum aparelho ativo com esse id.\n");
		assert.match(none, /^1: uso: bot revoke/);
		assert.match(bad, /^1: uso: bot stats/);
		assert.match(stats, /^Últimos 7 dias.*nenhuma/s);
	});

	it("never shows a service's secret on the terminal, and changes only what was asked", async (t) => {
		const data = await tempDir(t);
		/** Runs `bot` in a terminal of its own, answering each question as it comes; returns all the screen showed. */
		const bot = (command: string, answers: string[] = []) =>
			new Promise<string>((resolve, reject) => {
				const child = spawn("script", ["-qec", `${process.execPath} ${CLI} ${command}`, "/dev/null"], { env: envOf(data) });
				let screen = "";
				let asked = 0;
				const stuck = setTimeout(() => child.kill(), 10_000);
				child.stdout.on("data", (chunk) => {
					screen += chunk;
					// A question ends in a space (after any escape codes), and the terminal waits for its answer.
					if (/\S $/.test(stripVTControlCharacters(screen)) && asked < answers.length) child.stdin.write(`${answers[asked++]}\n`);
				});
				child.on("error", reject);
				child.on("close", () => {
					clearTimeout(stuck);
					resolve(screen);
				});
			});
		const url = await hours(t);
		const services = new Services(new FileCredentialStore(join(data, "credentials.json")));
		const first = await bot("service add horas", [url, "horas trabalhadas", SECRET]);
		assert.match(first, /Guardado; .*Liberado: ver_horas\./);
		assert.ok(!first.includes(SECRET), first);
		const [ver, apagar] = TOOLS.map(({ annotations, ...tool }) => ({ ...tool, readOnly: annotations.readOnlyHint }));
		const saved = { name: "horas", url, secret: SECRET, about: "horas trabalhadas", tools: [ver] };
		assert.deepEqual(await services.get("horas"), saved);

		const refused = await bot("service add horas", ["outro-segredo"]);
		assert.ok(!refused.includes("outro-segredo") && !refused.includes("Guardado"), refused);
		assert.deepEqual(await services.get("horas"), saved);

		assert.match(await bot("service allow horas apagar_tudo"), /horas não oferece: apagar_tudo/);
		await bot("service allow horas apagar_horas ver_horas");
		await bot("service about horas 'horas de cada pessoa'");
		assert.match(await bot("service add horas", [SECRET]), /Liberado: ver_horas apagar_horas\./);
		assert.deepEqual(await services.get("horas"), { ...saved, about: "horas de cada pessoa", tools: [ver, apagar] });
		const [list, tools, open] = await Promise.all([
			bot("service list"),
			bot("service tools horas"),
			bot("service add aberto", ["http://bot.example.com/mcp", "x", SECRET]),
		]);
		assert.equal(list, `horas  ${url}\r\n    horas de cada pessoa\r\n    liberado: ver_horas apagar_horas\r\n`);
		assert.equal(tools, "✓ ver_horas  [só leitura] faz ver_horas\r\n✓ apagar_horas  faz apagar_horas\r\n");
		assert.match(open, /o endereço precisa começar com https/);
		await bot("service remove horas");
		assert.deepEqual(await services.all(), []);
	});
});

const SECRET = "segredo-do-cofre";
const TOOLS = ["ver_horas", "apagar_horas"].map((name) => ({
	name,
	description: `faz ${name}`,
	inputSchema: { type: "object" as const },
	annotations: { readOnlyHint: name === "ver_horas" },
}));

/** An MCP server that offers these tools to who has the secret. */
async function hours(t: TestContext) {
	const http = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		if (req.headers.authorization !== `Bearer ${SECRET}`) return void res.writeHead(401).end();
		if (req.method !== "POST") return void res.writeHead(405).end();
		const { id, method } = JSON.parse(body);
		if (id === undefined) return void res.writeHead(202).end();
		const result =
			method === "initialize"
				? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } }
				: { tools: TOOLS };
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	atEnd(t, () => {
		http.closeAllConnections();
		http.close();
	});
	return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}
