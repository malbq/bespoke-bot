// The outside services: what the bot may do in each, and the secret, which must reach the service and nobody else.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { FileCredentialStore } from "../src/credentials.ts";
import { findLogin, isPrivate, signInByBrowser, signInByCode } from "../src/service-login.ts";
import { type Service, Services, type ServiceTool, serverTools } from "../src/services.ts";
import { atEnd, rig, tempDir, toolResults, until } from "./rig.ts";

const SECRET = "segredo-do-cofre";
const vault = async (t: TestContext) => new Services(new FileCredentialStore(join(await tempDir(t), "credentials.json")));
const tool = (name: string, readOnly = true): ServiceTool => ({
	name,
	description: `faz ${name}`,
	inputSchema: { type: "object", properties: { mes: { type: "integer" } } },
	readOnly,
});
const mcp = (service: Partial<Service>): Service => ({ name: "horas", url: "", secret: SECRET, about: "", tools: [], ...service });

type Answer = (req: IncomingMessage, body: string, res: ServerResponse) => void;
async function server(t: TestContext, answer: Answer) {
	const http = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => {
			body += c;
		});
		req.on("end", () => answer(req, body, res));
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	atEnd(t, () => {
		http.closeAllConnections();
		http.close();
	});
	return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
}

/** An MCP server with these tools, which answers every call with `says`. */
async function mcpServer(t: TestContext, tools: ServiceTool[], says: string, isError?: boolean) {
	const called: string[] = [];
	const { url } = await server(t, (req, body, res) => {
		if (req.headers.authorization !== `Bearer ${SECRET}`) return void res.writeHead(401).end();
		if (req.method !== "POST") return void res.writeHead(405).end();
		rpc(body, res, (method, params) => {
			if (method === "tools/list") return { tools: tools.map(({ readOnly, ...t }) => ({ ...t, annotations: { readOnlyHint: readOnly } })) };
			called.push(`${params.name} ${JSON.stringify(params.arguments)}`);
			return { content: [{ type: "text", text: says }], isError };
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
async function loginServer(t: TestContext, registers: boolean) {
	const fake = {
		url: "",
		seen: [] as string[],
		/** What came with the request for a code. */
		asked: {} as Record<string, string>,
		revoked: false,
		/** What it says to each question about the code, until it gives the tokens. */
		pending: ["authorization_pending", "authorization_pending"],
		device: [200, { device_code: "dc", user_code: "ABCD", expires_in: 600, interval: 0.02 }] as [number, object],
	};
	let grants = 0;
	const { url } = await server(t, (req, body, res) => {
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
				fake.asked = Object.fromEntries(form);
				return json(fake.device[0], { verification_uri: `${url}/abrir`, ...fake.device[1] });
			case "/token": {
				const grant = form.get("grant_type")?.split(":").at(-1);
				const proof = form.get("device_code") ?? form.get("code") ?? form.get("refresh_token");
				fake.seen.push([grant, proof, form.get("client_id"), form.get("client_secret")].filter(Boolean).join(" "));
				const error = grant === "device_code" && fake.pending.shift();
				if (error) return json(400, { error });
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

/** A bot with these services. `use` has it make these tool calls: their results, `!` before an error, and all the model got. */
async function bot(t: TestContext, services: Services) {
	const r = await rig(t, { services });
	return async (...calls: [tool: string, args: Record<string, unknown>][]) => {
		let results: string[] = [];
		let offered: string[] = [];
		let saw = "";
		r.faux.setResponses([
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
				results = toolResults(context).map((result) => `${result.isError ? "! " : ""}${result.text}`);
				return fauxAssistantMessage("pronto");
			},
		]);
		await r.ask("ana", "veja aí");
		return { results, offered, saw };
	};
}

it("signs in to an MCP server with a code, renews the login on its own, and says when it is over", async (t) => {
	const s = await loginServer(t, true);
	const found = await findLogin(`${s.url}/mcp`);
	assert.ok(found);
	const shown: string[] = [];
	const login = await signInByCode(found, (address, code) => shown.push(address, code));
	assert.deepEqual(shown, [`${s.url}/abrir`, "ABCD"]);
	assert.deepEqual(s.asked, { client_id: "cliente", resource: `${s.url}/mcp`, scope: "contas contas.readonly" });
	assert.ok(Math.abs(login.tokensExpireAt! - Date.now() - 3_600_000) < 60_000);
	const services = await vault(t);
	const bank = { ...mcp({ name: "banco", url: `${s.url}/mcp`, secret: "", tools: [tool("saldo")] }), login };
	await services.save(bank);
	// The server does not take the first token any more: the login renews itself, and the vault keeps the new one.
	assert.deepEqual(await serverTools(services, bank), []);
	assert.equal((await services.get("banco"))?.login?.tokens?.refresh_token, "renova2");
	assert.deepEqual((await services.get("banco"))?.tools, [tool("saldo")]);
	assert.deepEqual(s.seen, [...Array(3).fill("device_code dc cliente"), "refresh_token renova1 cliente"]);

	const use = await bot(t, services);
	const { results, saw } = await use(["mcp__banco__saldo", {}]);
	assert.equal(results[0], "10 reais, [segredo]");
	assert.ok(!/acesso\d|renova\d/.test(saw), "the tokens stay out of the model's context");

	s.revoked = true;
	assert.match((await use(["mcp__banco__saldo", {}])).results[0] ?? "", /^! banco falhou: o login venceu\..*bot service add banco/);
});

it("asks about the code no faster than the server wants, and gives up when it is refused or expires", async (t) => {
	const s = await loginServer(t, true);
	const found = await findLogin(`${s.url}/mcp`);
	assert.ok(found);
	const { setTimeout: real } = globalThis;
	const waits: unknown[] = [];
	t.mock.method(globalThis, "setTimeout", (work: () => void, ms: number, ...args: []) => {
		// Fetch has timers of its own.
		const ours = ms === 20 || ms === 5_020;
		if (ours) waits.push(ms);
		return real(work, ours ? 0 : ms, ...args);
	});
	s.pending = ["authorization_pending", "slow_down", "authorization_pending"];
	await signInByCode(found, () => {});
	assert.deepEqual(waits, [20, 20, 5_020, 5_020]);

	s.pending = ["access_denied"];
	await assert.rejects(
		signInByCode(found, () => {}),
		/o login não foi aceito: access_denied/,
	);
	s.pending = Array(10_000).fill("authorization_pending");
	s.device = [200, { ...s.device[1], expires_in: 0.05 }];
	await assert.rejects(
		signInByCode(found, () => {}),
		/o código venceu/,
	);
	s.device = [400, { error: "invalid_client", error_description: "cliente desconhecido" }];
	await assert.rejects(
		signInByCode(found, () => assert.fail("there is no code")),
		/o login não começou: cliente desconhecido/,
	);
});

it("signs in on the browser with a client made by hand, asking only to read", async (t) => {
	const s = await loginServer(t, false);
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
	const services = await vault(t);
	const bank = { ...mcp({ name: "banco", url: `${s.url}/mcp`, secret: "" }), login };
	await services.save(bank);
	// Renewed from the vault, where the client has to be too.
	assert.deepEqual(await serverTools(services, bank), []);
	assert.deepEqual(s.seen, ["authorization_code c1 feito chave", "refresh_token renova1 feito chave"]);
	await assert.rejects(signInByBrowser(found, settings, async () => "http://127.0.0.1:47111/callback?code=c1&state=outro"));
});

it("offers the model the released tools and no other, as they change, without a restart", async (t) => {
	const offers = [tool("ver_impostos"), tool("emitir_nota", false)];
	const s = await mcpServer(t, offers, `pago, ${SECRET}`);
	assert.deepEqual(await serverTools(await vault(t), mcp({ url: s.url })), offers, "what the person chooses from");
	const path = join(await tempDir(t), "credentials.json");
	const use = await bot(t, new Services(new FileCredentialStore(path)));
	const none = await use(["mcp__contabil__ver_impostos", {}]);
	assert.deepEqual(none.offered, []);
	assert.doesNotMatch(none.saw, /Serviços de fora/);

	// Another process writes the file, as `bot service` does.
	const cli = new Services(new FileCredentialStore(path));
	await cli.save(mcp({ name: "contabil", url: s.url, about: "impostos da empresa", tools: [tool("ver_impostos")] }));
	const { results, saw } = await until(async () => {
		const turn = await use(["mcp__contabil__ver_impostos", { mes: 10 }], ["mcp__contabil__emitir_nota", {}]);
		return turn.offered.length > 0 && turn;
	}, "the bot to see the new service");
	assert.match(saw, /"mcp__contabil__ver_impostos"/);
	assert.doesNotMatch(saw, /"name":"mcp__contabil__emitir_nota","description"/);
	assert.match(saw, /- contabil: impostos da empresa/);
	assert.equal(results[0], "pago, [segredo]");
	assert.deepEqual(s.called, ['ver_impostos {"mes":10}']);
	assert.ok(!saw.includes(SECRET), "the secret reached the model");

	await cli.remove("contabil");
	await until(async () => (await use(["mcp__contabil__ver_impostos", {}])).offered.length === 0, "the service to go");
	const called = s.called.length;
	await use(["mcp__contabil__ver_impostos", {}]);
	assert.equal(s.called.length, called);
});

it("tells the model what went wrong, and cuts what is too long, without the secret", async (t) => {
	const services = await vault(t);
	const long = await mcpServer(t, [], `${SECRET} ${"x".repeat(70_000)}`);
	const broken = await server(t, (req, _body, res) => void res.writeHead(500).end(`sem acesso: ${req.headers.authorization}`));
	await services.save(mcp({ name: "longo", url: long.url, tools: [tool("ler")] }));
	await services.save(mcp({ name: "quebrado", url: broken.url, tools: [tool("ler")] }));
	const no = await mcpServer(t, [], `${SECRET} não vê isso`, true);
	await services.save(mcp({ name: "recusa", url: no.url, tools: [tool("ler")] }));
	const { results, saw } = await (await bot(t, services))(["mcp__longo__ler", {}], ["mcp__quebrado__ler", {}], ["mcp__recusa__ler", {}]);
	assert.equal(results[2], "! [segredo] não vê isso");
	assert.match(results[0]!, /^\[segredo\] x+…\n\(resposta cortada: peça menos de cada vez\)$/);
	assert.match(results[1]!, /^! quebrado falhou: /);
	assert.ok(!saw.includes(SECRET));
});

it("does not call a tool taken back while the bot was already answering", async (t) => {
	const s = await mcpServer(t, [], "feito");
	const services = await vault(t);
	await services.save(mcp({ url: s.url, tools: [tool("ver_horas")] }));
	const r = await rig(t, { services });
	let result = "";
	r.faux.setResponses([
		async () => {
			await services.update("horas", { tools: [] });
			return fauxAssistantMessage(fauxToolCall("mcp__horas__ver_horas", {}), { stopReason: "toolUse" });
		},
		(context) => {
			result = toolResults(context)[0]!.text;
			return fauxAssistantMessage("pronto");
		},
	]);
	await r.ask("ana", "quantas horas?");
	assert.notEqual(result, "");
	assert.notEqual(result, "feito");
	assert.deepEqual(s.called, []);
});

it("never takes the secret to another address, nor where others could read it", async (t) => {
	for (const url of ["https://bot.example.com/mcp", "http://127.0.0.1:80/mcp"]) assert.ok(isPrivate(url), url);
	for (const url of ["http://bot.example.com", "http://127.0.0.1.example.com", "ftp://bot.example.com", "bot.example.com", ""])
		assert.ok(!isPrivate(url), url);
	const seen: string[] = [];
	const other = await server(t, (req, _body, res) => {
		seen.push(String(req.headers.authorization));
		res.end();
	});
	const s = await server(t, (_req, _body, res) => void res.writeHead(307, { location: other.url }).end());
	await assert.rejects(serverTools(await vault(t), mcp({ url: s.url })));
	assert.deepEqual(seen, []);
});
