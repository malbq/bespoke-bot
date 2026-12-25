// The servers of others, played by the tests on this machine: ChatGPT, MCP servers and their logins.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import type { ServiceTool } from "../src/services.ts";
import { atEnd } from "./rig.ts";

/** The token the MCP servers here take. */
export const SECRET = "segredo-do-cofre";
export const tool = (name: string, readOnly = true): ServiceTool => ({
	name,
	description: `faz ${name}`,
	inputSchema: { type: "object", properties: { mes: { type: "integer" } } },
	readOnly,
});

type Answer = (req: IncomingMessage, body: Buffer, res: ServerResponse) => void;
export async function server(t: TestContext, answer: Answer) {
	const http = createServer((req, res) => {
		const body: Buffer[] = [];
		req.on("data", (c) => body.push(c));
		req.on("end", () => answer(req, Buffer.concat(body), res));
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	atEnd(t, () => {
		http.closeAllConnections();
		http.close();
	});
	return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
}
const json = (res: ServerResponse, status: number, value: unknown) =>
	void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

/** An MCP server with these tools, which answers every call with `says`. */
export async function mcpServer(t: TestContext, tools: ServiceTool[], says: string, isError?: boolean) {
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

function rpc(body: Buffer, res: ServerResponse, answer: (method: string, params: Record<string, unknown>) => unknown) {
	const { id, method, params } = JSON.parse(String(body));
	if (id === undefined) return void res.writeHead(202).end();
	const result =
		method === "initialize"
			? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } }
			: answer(method, params);
	json(res, 200, { jsonrpc: "2.0", id, result });
}

/**
 * An MCP server with a login whose tokens are "acesso1", "acesso2"…: it takes only the second, so the first must be
 * renewed. Like Google when `registers` is false: only a client made by hand, and codes that would not work. Without
 * `codes`, it only takes who signs in on a browser.
 */
export async function loginServer(t: TestContext, { registers = true, codes = true } = {}) {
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
		const form = new URLSearchParams(String(body));
		switch (req.url) {
			case "/.well-known/oauth-protected-resource/mcp":
				return json(res, 200, {
					resource: `${url}/mcp`,
					authorization_servers: [url],
					scopes_supported: ["contas", "contas.readonly"],
				});
			case "/.well-known/oauth-authorization-server":
				return json(res, 200, {
					issuer: url,
					authorization_endpoint: `${url}/authorize`,
					token_endpoint: `${url}/token`,
					...(registers ? { registration_endpoint: `${url}/register` } : {}),
					...(codes ? { device_authorization_endpoint: `${url}/device` } : {}),
					response_types_supported: ["code"],
					token_endpoint_auth_methods_supported: [registers ? "none" : "client_secret_post"],
					code_challenge_methods_supported: ["S256"],
				});
			case "/register":
				return json(res, 201, { ...JSON.parse(String(body)), client_id: "cliente" });
			case "/device":
				fake.asked = Object.fromEntries(form);
				return json(res, fake.device[0], { verification_uri: `${url}/abrir`, ...fake.device[1] });
			case "/token": {
				const grant = form.get("grant_type")?.split(":").at(-1);
				const proof = form.get("device_code") ?? form.get("code") ?? form.get("refresh_token");
				fake.seen.push([grant, proof, form.get("client_id"), form.get("client_secret")].filter(Boolean).join(" "));
				const error = grant === "device_code" && fake.pending.shift();
				if (error) return json(res, 400, { error });
				if (fake.revoked) return json(res, 400, { error: "invalid_grant" });
				grants++;
				return json(res, 200, {
					access_token: `acesso${grants}`,
					refresh_token: `renova${grants}`,
					token_type: "Bearer",
					expires_in: 3600,
				});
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

/** What the model says: a text, or the call of a tool. */
type Said = string | { tool: string; args: object };

/**
 * What the bot uses on the internet, for programs whose requests come through `reroute.ts`: ChatGPT (the login with a
 * code, and the model) and Google's notifications.
 */
export async function internet(t: TestContext) {
	let confirm = () => {};
	let grants = 0;
	const token = () => `x.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "conta" }, grant: grants }))}.x`;
	const fake = {
		url: "",
		/** Seconds a token is good for. */
		lasts: 3600,
		/** Whether the person refuses the login instead of confirming it. */
		refuses: false,
		/** The person confirms the code, on some device. */
		confirmed: new Promise<void>((resolve) => {
			confirm = resolve;
		}),
		confirm: () => confirm(),
		/** The tokens given: by the login, and by each renewal. */
		grants: [] as string[],
		/** All that the model was sent, in order. */
		requests: [] as string[],
		/** What it answers to each. */
		model: (_request: string): Said | Promise<Said> => "ok",
		/** The notifications sent: to which phone, and what it gets. */
		pushes: [] as { fid: string; data: { m: string } }[],
	};
	const { url } = await server(t, async (req, body, res) => {
		switch (req.url) {
			case "/auth.openai.com/api/accounts/deviceauth/usercode":
				return json(res, 200, { device_auth_id: "aparelho", user_code: "ABCD-1234", interval: 0 });
			case "/auth.openai.com/api/accounts/deviceauth/token":
				await fake.confirmed;
				if (fake.refuses) return json(res, 400, { error: "access_denied" });
				return json(res, 200, { authorization_code: "codigo", code_verifier: "prova" });
			case "/auth.openai.com/oauth/token": {
				const form = new URLSearchParams(String(body));
				const good = form.get("code") === "codigo" || form.get("refresh_token") === `renova${grants}`;
				if (!good) return json(res, 400, { error: "invalid_grant" });
				grants++;
				fake.grants.push(String(form.get("grant_type")));
				return json(res, 200, { access_token: token(), refresh_token: `renova${grants}`, expires_in: fake.lasts });
			}
			case "/chatgpt.com/backend-api/codex/responses": {
				if (grants === 0 || req.headers.authorization !== `Bearer ${token()}`)
					return json(res, 401, { error: { message: "token inválido" } });
				const request = String(req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(body) : body);
				fake.requests.push(request);
				const said = await fake.model(request);
				const id = `item${fake.requests.length}`;
				const item =
					typeof said === "string"
						? { type: "message", id, role: "assistant", status: "completed", content: [{ type: "output_text", text: said }] }
						: { type: "function_call", id, call_id: `c${id}`, name: said.tool, arguments: JSON.stringify(said.args) };
				const usage = { input_tokens: 1000, output_tokens: 10, total_tokens: 1010, input_tokens_details: { cached_tokens: 900 } };
				res.writeHead(200, {
					"content-type": "text/event-stream",
					"x-codex-plan-type": "plus",
					"x-codex-primary-used-percent": "42",
					"x-codex-primary-window-minutes": "300",
					"x-codex-primary-reset-at": String(Math.ceil(Date.now() / 1000) + 3600),
					"x-codex-secondary-used-percent": "7",
					"x-codex-secondary-window-minutes": "10080",
					"x-codex-secondary-reset-at": String(Math.ceil(Date.now() / 1000) + 86_400),
				});
				for (const event of [
					{ type: "response.output_item.done", output_index: 0, item },
					{ type: "response.completed", response: { id: `r${id}`, status: "completed", usage } },
				])
					res.write(`data: ${JSON.stringify(event)}\n\n`);
				return void res.end();
			}
			case "/oauth2.googleapis.com/token":
				return json(res, 200, { access_token: "google", expires_in: 3599 });
			case "/fcm.googleapis.com/v1/projects/projeto/messages:send":
				if (req.headers.authorization !== "Bearer google") return void res.writeHead(401).end();
				fake.pushes.push(JSON.parse(String(body)).message);
				return json(res, 200, { name: "projects/projeto/messages/1" });
		}
		// Anything else a program looks for on the internet is not there.
		res.writeHead(404).end();
	});
	fake.url = url;
	return fake;
}
