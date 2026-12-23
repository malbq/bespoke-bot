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
import { findLogin, signInByBrowser, signInByCode } from "../src/service-login.ts";
import { type Service, Services, type ServiceTool, serverTools } from "../src/services.ts";

const SECRET = "segredo-do-cofre";
let dir: string;
let n = 0;
before(async () => {
	dir = await mkdtemp(join(tmpdir(), "bot-services-"));
});
/** Everything opened, closed at the end also when a test fails. */
const open: (() => unknown)[] = [];
after(async () => {
	for (const close of open) await close();
	await rm(dir, { recursive: true, force: true });
});
const vault = (path = join(dir, `c${++n}.json`)) => new Services(new FileCredentialStore(path));
const tool = (name: string, readOnly = true): ServiceTool => ({
	name,
	description: `faz ${name}`,
	inputSchema: { type: "object", properties: { mes: { type: "integer" } } },
	readOnly,
});
const mcp = (service: Partial<Service>): Service => ({ name: "horas", url: "", secret: SECRET, about: "", tools: [], ...service });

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
	open.push(() => http.close());
	return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
}

/** An MCP server with these tools, which answers every call with `says`. */
async function mcpServer(tools: ServiceTool[], says: string) {
	const called: string[] = [];
	const { url } = await server((req, body, res) => {
		if (req.headers.authorization !== `Bearer ${SECRET}`) return void res.writeHead(401).end();
		if (req.method !== "POST") return void res.writeHead(405).end();
		rpc(body, res, (method, params) => {
			if (method === "tools/list") return { tools: tools.map(({ readOnly, ...t }) => ({ ...t, annotations: { readOnlyHint: readOnly } })) };
			called.push(`${params.name} ${JSON.stringify(params.arguments)}`);
			return { content: [{ type: "text", text: says }] };
		});
	});
	return { url: `${url}/mcp`, called };
}

function rpc(body: string, res: ServerResponse, answer: (method: string, params: Record<string, unknown>) => unknown) {
	const { id, method, params } = JSON.parse(body);
	if (id === undefined) return void res.writeHead(202).end();
	const result =
		method === "initialize"
			? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } }
			: answer(method, params);
	res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

/**
 * An MCP server with a login whose tokens are "acesso1", "acesso2"…: it takes only the second, so the first must be
 * renewed. Like Google when `registers` is false: only a client made by hand, and codes that would not work.
 */
async function loginServer(registers: boolean) {
	const fake = { url: "", seen: [] as string[], revoked: false };
	let polls = 0;
	let grants = 0;
	const { url } = await server((req, body, res) => {
		const json = (status: number, value: unknown) =>
			void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
		const form = new URLSearchParams(body);
		const tokens = () =>
			json(200, { access_token: `acesso${++grants}`, refresh_token: `renova${grants}`, token_type: "Bearer", expires_in: 3600 });
		switch (req.url) {
			case "/.well-known/oauth-protected-resource/mcp":
				return json(200, { resource: `${url}/mcp`, authorization_servers: [url], scopes_supported: ["contas", "contas.readonly"] });
			case "/.well-known/oauth-authorization-server":
				return json(200, {
					issuer: url,
					authorization_endpoint: `${url}/authorize`,
					token_endpoint: `${url}/token`,
					...(registers ? { registration_endpoint: `${url}/register` } : {}),
					device_authorization_endpoint: `${url}/device`,
					response_types_supported: ["code"],
					token_endpoint_auth_methods_supported: [registers ? "none" : "client_secret_post"],
					code_challenge_methods_supported: ["S256"],
				});
			case "/register":
				return json(201, { ...JSON.parse(body), client_id: "cliente" });
			case "/device":
				return json(200, { device_code: "dc", user_code: "ABCD", verification_uri: `${url}/abrir`, expires_in: 600, interval: 0.02 });
			case "/token": {
				const grant = form.get("grant_type")?.split(":").at(-1);
				const proof = form.get("device_code") ?? form.get("code") ?? form.get("refresh_token");
				fake.seen.push([grant, proof, form.get("client_id"), form.get("client_secret")].filter(Boolean).join(" "));
				if (grant === "device_code" && ++polls < 3) return json(400, { error: "authorization_pending" });
				return fake.revoked ? json(400, { error: "invalid_grant" }) : tokens();
			}
		}
		if (req.url !== "/mcp") return void res.writeHead(404).end();
		if (fake.revoked || req.headers.authorization !== "Bearer acesso2")
			return void res
				.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${url}/.well-known/oauth-protected-resource/mcp"` })
				.end();
		if (req.method !== "POST") return void res.writeHead(405).end();
		rpc(body, res, (method) => (method === "tools/list" ? { tools: [] } : { content: [{ type: "text", text: "10 reais, acesso2" }] }));
	});
	fake.url = url;
	return fake;
}

/** A bot with these services. `use` has it make these tool calls, and gives their results and all the model got. */
async function bot(services: Services) {
	const db = await openDb(join(dir, `t${++n}.sqlite`));
	const chatlog = new ChatLog(db);
	const ana = String((await chatlog.addPerson("ana"))?.id);
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 500_000 }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const model = { provider: faux.getModel().provider, modelId: faux.getModel().id };
	const core = await Core.open({ db, chatlog, models, model, services });
	open.push(() => core.close());
	const use = async (...calls: [tool: string, args: Record<string, unknown>][]) => {
		const results: string[] = [];
		let offered: string[] = [];
		let saw = "";
		faux.setResponses([
			fauxAssistantMessage(
				calls.map(([name, args]) => fauxToolCall(name, args as Record<string, never>)),
				{ stopReason: "toolUse" },
			),
			(context) => {
				saw = JSON.stringify(context);
				const tools = new Set<string>();
				for (const m of context.messages) {
					if (m.role !== "system") continue;
					for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
					for (const t of m.toolsAdded ?? []) tools.add(t.name);
				}
				offered = [...tools].filter((name) => name.startsWith("mcp__"));
				for (const m of context.messages.slice(-calls.length))
					if (m.role === "toolResult") results.push((m.content as { text?: string }[]).map((c) => c.text ?? "").join(""));
				return fauxAssistantMessage("pronto");
			},
		]);
		await core.receive((await chatlog.append({ id: `s${++n}`, author: ana, text: "veja aí", ts: Date.now() })).message);
		await core.harness.waitForIdle(BG);
		return { results, offered, saw };
	};
	return use;
}

describe("services", () => {
	it("signs in to an MCP server with a code, renews the login on its own, and says when it is over", async () => {
		const s = await loginServer(true);
		const found = await findLogin(`${s.url}/mcp`);
		assert.ok(found);
		const shown: string[] = [];
		const login = await signInByCode(found, (address, code) => shown.push(address, code));
		assert.deepEqual(shown, [`${s.url}/abrir`, "ABCD"]);
		const services = vault();
		const bank = { ...mcp({ name: "banco", url: `${s.url}/mcp`, secret: "", tools: [tool("saldo")] }), login };
		await services.save(bank);
		// The server does not take the first token any more: the login renews itself, and the vault keeps the new one.
		assert.deepEqual(await serverTools(services, bank), []);
		assert.equal((await services.get("banco"))?.login?.tokens?.refresh_token, "renova2");
		assert.deepEqual((await services.get("banco"))?.tools, [tool("saldo")]);
		assert.deepEqual(s.seen, [...Array(3).fill("device_code dc cliente"), "refresh_token renova1 cliente"]);

		const use = await bot(services);
		const { results, saw } = await use(["mcp__banco__saldo", {}]);
		assert.equal(results[0], "10 reais, [segredo]");
		assert.ok(!/acesso\d|renova\d/.test(saw), "the tokens stay out of the model's context");

		s.revoked = true;
		assert.match((await use(["mcp__banco__saldo", {}])).results[0] ?? "", /o login venceu\..*bot service add banco/);
	});

	it("signs in on the browser with a client made by hand, asking only to read", async () => {
		const s = await loginServer(false);
		const found = await findLogin(`${s.url}/mcp`);
		assert.ok(found);
		assert.equal(found.codes, undefined, "codes it would refuse");
		assert.equal(found.registers, false);
		const settings = { clientId: "feito", clientSecret: "chave", scope: "contas.readonly" };
		const login = await signInByBrowser(found, settings, async (address) => {
			const asked = new URL(address).searchParams;
			assert.equal(asked.get("client_id"), "feito");
			assert.equal(asked.get("scope"), "contas.readonly");
			return `${asked.get("redirect_uri")}?code=c1&state=${asked.get("state")}`;
		});
		const services = vault();
		const bank = { ...mcp({ name: "banco", url: `${s.url}/mcp`, secret: "" }), login };
		await services.save(bank);
		// Renewed from the vault, where the client has to be too.
		assert.deepEqual(await serverTools(services, bank), []);
		assert.deepEqual(s.seen, ["authorization_code c1 feito chave", "refresh_token renova1 feito chave"]);
		await assert.rejects(signInByBrowser(found, settings, async () => "http://127.0.0.1:47111/callback?code=c1&state=outro"));
	});

	it("offers the model the released tools and no other, as they change, without a restart", async () => {
		const s = await mcpServer([tool("ver_impostos"), tool("emitir_nota", false)], `pago, ${SECRET}`);
		const path = join(dir, "vivo.json");
		const use = await bot(vault(path));
		const none = await use(["mcp__contabil__ver_impostos", {}]);
		assert.deepEqual(none.offered, []);
		assert.doesNotMatch(none.saw, /Serviços de fora/);

		// Another process writes the file, as `bot service` does.
		const cli = vault(path);
		await cli.save(mcp({ name: "contabil", url: s.url, about: "impostos da empresa", tools: [tool("ver_impostos")] }));
		await new Promise((resolve) => setTimeout(resolve, 100));
		const { results, offered, saw } = await use(["mcp__contabil__ver_impostos", { mes: 10 }], ["mcp__contabil__emitir_nota", {}]);
		assert.deepEqual(offered, ["mcp__contabil__ver_impostos"]);
		assert.match(saw, /- contabil: impostos da empresa/);
		assert.equal(results[0], "pago, [segredo]");
		assert.deepEqual(s.called, ['ver_impostos {"mes":10}']);
		assert.ok(!saw.includes(SECRET), "the secret reached the model");

		await cli.remove("contabil");
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual((await use(["mcp__contabil__ver_impostos", {}])).offered, []);
		assert.equal(s.called.length, 1);
	});

	it("never takes the secret to another address", async () => {
		const seen: string[] = [];
		const other = await server((req, _body, res) => {
			seen.push(String(req.headers.authorization));
			res.end();
		});
		const s = await server((_req, _body, res) => void res.writeHead(307, { location: other.url }).end());
		await assert.rejects(serverTools(vault(), mcp({ url: s.url })));
		assert.deepEqual(seen, []);
	});

	it("never shows the secret on the terminal, and changes only what was asked", async () => {
		const data = join(dir, "cli");
		/** Runs `bot` in a terminal of its own, answering each question as it comes; returns all the screen showed. */
		const cli = (command: string, answers: string[] = []) =>
			new Promise<string>((resolve, reject) => {
				const child = spawn(
					"script",
					["-qec", `${process.execPath} ${join(import.meta.dirname, "..", "src", "cli.ts")} ${command}`, "/dev/null"],
					{
						env: { ...process.env, BOT_DATA: data },
					},
				);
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
		const s = await mcpServer([tool("ver_horas"), tool("apagar_horas", false)], "");
		const first = await cli("service add horas", [s.url, "horas trabalhadas", SECRET]);
		assert.match(first, /Guardado; .*Liberado: ver_horas\./);
		assert.ok(!first.includes(SECRET), first);
		const saved = mcp({ url: s.url, about: "horas trabalhadas", tools: [tool("ver_horas")] });
		assert.deepEqual(await services.get("horas"), saved);

		const refused = await cli("service add horas", ["outro-segredo"]);
		assert.ok(!refused.includes("outro-segredo") && !refused.includes("Guardado"), refused);
		assert.deepEqual(await services.get("horas"), saved);

		await cli("service allow horas apagar_horas ver_horas");
		await cli("service about horas 'horas de cada pessoa'");
		assert.match(await cli("service add horas", [SECRET]), /Liberado: ver_horas apagar_horas\./);
		assert.deepEqual(await services.get("horas"), {
			...saved,
			about: "horas de cada pessoa",
			tools: [tool("ver_horas"), tool("apagar_horas", false)],
		});
		assert.ok(!(await cli("service list")).includes(SECRET));
		await cli("service remove horas");
		assert.deepEqual(await services.all(), []);
	});
});
