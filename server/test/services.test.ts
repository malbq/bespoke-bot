// The outside services: what the bot may do in each, and the secret, which must reach the service and nobody else.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ChatLog } from "../src/chatlog.ts";
import { Core } from "../src/core.ts";
import { FileCredentialStore } from "../src/credentials.ts";
import { openDb } from "../src/db.ts";
import { signIn } from "../src/service-login.ts";
import { type Service, Services, serverTools } from "../src/services.ts";

const SECRET = "segredo-do-cofre";
let dir: string;
let n = 0;
before(async () => {
	dir = await mkdtemp(join(tmpdir(), "bot-services-"));
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});
const vault = () => new Services(new FileCredentialStore(join(dir, `c${++n}.json`)));
const api = (service: Partial<Service>): Service => ({
	name: "horas",
	kind: "api",
	url: "",
	header: "Authorization",
	prefix: "Bearer ",
	secret: SECRET,
	about: "horas trabalhadas",
	allow: ["GET"],
	...service,
});

type Answer = (req: IncomingMessage, body: string, res: ServerResponse) => void;
async function server(answer: Answer) {
	const http = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => {
			body += c;
		});
		req.on("end", () => answer(req, body, res));
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, close: () => http.close() };
}

/** What the bot gets from these tool calls, and everything the model saw. */
async function use(services: Services, calls: [tool: string, args: Record<string, string>][]) {
	const db = await openDb(join(dir, `t${++n}.sqlite`));
	const chatlog = new ChatLog(db);
	const ana = String((await chatlog.addPerson("ana"))?.id);
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 500_000 }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
	const core = await Core.open({ db, chatlog, models, model, services });
	const results: string[] = [];
	let saw = "";
	faux.setResponses([
		fauxAssistantMessage(
			calls.map(([tool, args]) => fauxToolCall(tool, args)),
			{ stopReason: "toolUse" },
		),
		(context) => {
			saw = JSON.stringify(context);
			for (const m of context.messages)
				if (m.role === "toolResult") results.push((m.content as { text?: string }[]).map((c) => c.text ?? "").join(""));
			return fauxAssistantMessage("pronto");
		},
	]);
	await core.receive((await chatlog.append({ id: `s${n}`, author: ana, text: "veja aí", ts: Date.now() })).message);
	await core.harness.waitForIdle(BG);
	await core.close();
	return { results, saw };
}

describe("services", () => {
	it("calls an API only as allowed, only under its address, and never shows the secret", async () => {
		const seen: string[] = [];
		const other = await server((req, _body, res) => {
			seen.push(`outro ${req.headers.authorization}`);
			res.end("{}");
		});
		const s = await server((req, _body, res) => {
			seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
			if (req.url === "/v9/fora") res.writeHead(302, { location: other.url }).end();
			else res.end(JSON.stringify({ horas: 88, eco: req.headers.authorization }));
		});
		const services = vault();
		await services.save(api({ url: `${s.url}/v9` }));
		const ask = (method: string, path: string): [string, Record<string, string>] => ["service_request", { service: "horas", method, path }];
		const { results, saw } = await use(services, [
			ask("GET", "/me?mes=10"),
			ask("DELETE", "/me"),
			ask("GET", "/../admin"),
			ask("GET", "@outro.example/x"),
			ask("GET", "/fora"),
			["service_request", { service: "nada", method: "GET", path: "/" }],
			["service_tools", { service: "horas" }],
		]);
		s.close();
		other.close();
		assert.deepEqual(seen.sort(), [`GET /v9/fora Bearer ${SECRET}`, `GET /v9/me?mes=10 Bearer ${SECRET}`]);
		assert.match(results[0] ?? "", /^HTTP 200\n.*"horas":88.*Bearer \[segredo\]/s);
		assert.match(results[1] ?? "", /DELETE não está liberado/);
		assert.match(results[2] ?? "", /só o caminho/);
		assert.match(results[3] ?? "", /só o caminho/);
		assert.match(results[4] ?? "", /horas falhou/);
		assert.match(results[5] ?? "", /Não há serviço nada\. Ligados: horas/);
		assert.match(results[6] ?? "", /use service_request/);
		assert.match(saw, /horas \(API: service_request\): horas trabalhadas/);
		assert.ok(!saw.includes(SECRET), "the secret reached the model");
	});

	it("signs in to an MCP server with a code, renews the login on its own, and says when it is over", async () => {
		let polls = 0;
		let grants = 0;
		let revoked = false;
		const seen: string[] = [];
		const s = await server((req, body, res) => {
			const json = (status: number, value: unknown) =>
				void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
			const form = new URLSearchParams(body);
			const tokens = () =>
				json(200, { access_token: `acesso${++grants}`, refresh_token: `renova${grants}`, token_type: "Bearer", expires_in: 3600 });
			switch (req.url) {
				case "/.well-known/oauth-protected-resource/mcp":
					return json(200, { resource: `${s.url}/mcp`, authorization_servers: [s.url], scopes_supported: ["offline_access"] });
				case "/.well-known/oauth-authorization-server":
					return json(200, {
						issuer: s.url,
						authorization_endpoint: `${s.url}/authorize`,
						token_endpoint: `${s.url}/token`,
						registration_endpoint: `${s.url}/register`,
						device_authorization_endpoint: `${s.url}/device`,
						response_types_supported: ["code"],
						token_endpoint_auth_methods_supported: ["none"],
						code_challenge_methods_supported: ["S256"],
					});
				case "/register":
					return json(201, { ...JSON.parse(body), client_id: "cliente" });
				case "/device":
					return json(200, { device_code: "dc", user_code: "ABCD", verification_uri: `${s.url}/abrir`, expires_in: 600, interval: 0.02 });
				case "/token":
					seen.push(
						`${form.get("grant_type")?.split(":").at(-1)} ${form.get("device_code") ?? form.get("refresh_token")} ${form.get("client_id")}`,
					);
					if (form.get("grant_type") !== "refresh_token") return ++polls < 3 ? json(400, { error: "authorization_pending" }) : tokens();
					return revoked ? json(400, { error: "invalid_grant" }) : tokens();
			}
			if (req.url !== "/mcp") return void res.writeHead(404).end();
			if (revoked || req.headers.authorization !== "Bearer acesso2")
				return void res
					.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${s.url}/.well-known/oauth-protected-resource/mcp"` })
					.end();
			if (req.method !== "POST") return void res.writeHead(405).end();
			const { id, method } = JSON.parse(body);
			if (id === undefined) return void res.writeHead(202).end();
			const result =
				method === "initialize"
					? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } }
					: method === "tools/list"
						? { tools: [] }
						: { content: [{ type: "text", text: "10 reais, acesso2" }] };
			json(200, { jsonrpc: "2.0", id, result });
		});
		const shown: string[] = [];
		const login = await signIn(`${s.url}/mcp`, (address, code) => shown.push(address, code));
		assert.deepEqual(shown, [`${s.url}/abrir`, "ABCD"]);
		const services = vault();
		const bank = { ...api({ name: "banco", kind: "mcp", url: `${s.url}/mcp`, secret: "", allow: ["saldo"] }), login };
		await services.save(bank);
		// The server does not take the first token any more: the login renews itself, and the vault keeps the new one.
		assert.deepEqual(await serverTools(services, bank), []);
		assert.equal((await services.get("banco"))?.login?.tokens?.refresh_token, "renova2");
		assert.deepEqual((await services.get("banco"))?.allow, ["saldo"]);
		assert.deepEqual(seen, [...Array(3).fill("device_code dc cliente"), "refresh_token renova1 cliente"]);

		const { results, saw } = await use(services, [["service_call", { service: "banco", tool: "saldo" }]]);
		assert.equal(results[0], "10 reais, [segredo]");
		assert.ok(!/acesso\d|renova\d/.test(saw), "the tokens stay out of the model's context");

		revoked = true;
		const over = await use(services, [["service_call", { service: "banco", tool: "saldo" }]]);
		assert.match(over.results[0] ?? "", /o login venceu\..*bot service add banco/);
		s.close();
	});

	it("shows and calls only the allowed tools of an MCP server", async () => {
		const called: string[] = [];
		const s = await server((req, body, res) => {
			if (req.headers.authorization !== `Bearer ${SECRET}`) return void res.writeHead(401).end();
			if (req.method !== "POST") return void res.writeHead(405).end();
			const { id, method, params } = JSON.parse(body);
			if (id === undefined) return void res.writeHead(202).end();
			const tool = (name: string) => ({ name, description: `faz ${name}`, inputSchema: { type: "object", properties: {} } });
			const answers: Record<string, () => unknown> = {
				initialize: () => ({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } }),
				"tools/list": () => ({ tools: [tool("ver_impostos"), tool("emitir_nota")] }),
				"tools/call": () => {
					called.push(`${params.name} ${JSON.stringify(params.arguments)}`);
					return { content: [{ type: "text", text: `pago, ${SECRET}` }] };
				},
			};
			res
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ jsonrpc: "2.0", id, result: answers[method]?.() ?? {} }));
		});
		const services = vault();
		await services.save(api({ name: "contabilidade", kind: "mcp", url: `${s.url}/mcp`, about: "impostos", allow: ["ver_impostos"] }));
		const { results, saw } = await use(services, [
			["service_tools", { service: "contabilidade" }],
			["service_call", { service: "contabilidade", tool: "ver_impostos", arguments: '{"mes":10}' }],
			["service_call", { service: "contabilidade", tool: "emitir_nota" }],
			["service_call", { service: "contabilidade", tool: "ver_impostos", arguments: "[1]" }],
		]);
		s.close();
		assert.match(results[0] ?? "", /^ver_impostos: faz ver_impostos\nParâmetros: \{/);
		assert.doesNotMatch(results[0] ?? "", /emitir_nota/);
		assert.equal(results[1], "pago, [segredo]");
		assert.match(results[2] ?? "", /emitir_nota não está liberado/);
		assert.match(results[3] ?? "", /objeto JSON/);
		assert.deepEqual(called, ['ver_impostos {"mes":10}']);
		assert.ok(!saw.includes(SECRET), "the secret reached the model");
	});

	it("never shows the secret on the terminal, and keeps the rest when only the token changes", async () => {
		const data = join(dir, "cli");
		/** Runs `bot` in a terminal of its own, answering each question as it comes; returns all the screen showed. */
		const bot = (command: string, answers: string[]) =>
			new Promise<string>((resolve, reject) => {
				const cli = join(import.meta.dirname, "..", "src", "cli.ts");
				const child = spawn("script", ["-qec", `${process.execPath} ${cli} ${command}`, "/dev/null"], {
					env: { ...process.env, BOT_DATA: data },
				});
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
		const services = new Services(new FileCredentialStore(join(data, "credentials.json")));
		const first = await bot("service add horas", ["https://api.example/v9", "n", "horas trabalhadas", SECRET, ""]);
		assert.match(first, /Guardado/);
		assert.ok(!first.includes(SECRET), first);
		const saved = await services.get("horas");
		assert.deepEqual(saved, api({ url: "https://api.example/v9" }));
		const second = await bot("service add horas", ["outro-segredo"]);
		assert.ok(!second.includes("outro-segredo"), second);
		assert.deepEqual(await services.get("horas"), { ...saved, secret: "outro-segredo" });
		await bot("service about horas 'horas de cada pessoa'", []);
		assert.deepEqual(await services.get("horas"), { ...saved, about: "horas de cada pessoa", secret: "outro-segredo" });
		assert.doesNotMatch(await bot("service list", []), /segredo/);
		await bot("service remove horas", []);
		assert.deepEqual(await services.all(), []);
	});
});
