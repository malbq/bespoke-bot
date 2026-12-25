// The outside services: what the bot may do in each, and the secret, which must reach the service and nobody else.
import assert from "node:assert/strict";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { FileCredentialStore } from "../src/credentials.ts";
import { findLogin, isPrivate, signInByCode } from "../src/service-login.ts";
import { type Service, Services, serverTools } from "../src/services.ts";
import { rig, tempDir, toolResults, until } from "./rig.ts";
import { loginServer, mcpServer, SECRET, server, tool } from "./servers.ts";

const vault = async (t: TestContext) => new Services(new FileCredentialStore(join(await tempDir(t), "credentials.json")));
const mcp = (service: Partial<Service>): Service => ({ name: "horas", url: "", secret: SECRET, about: "", tools: [], ...service });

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
	const s = await loginServer(t);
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
	const s = await loginServer(t);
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
