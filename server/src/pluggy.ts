// Pluggy (pluggy.ai): bank accounts read through its HTTP API. The client id and secret live in the credentials file,
// which the file tools' user cannot read, and so never reach the model: the tool trades them for an API key that
// lasts 2 hours, and the model chooses only the method, the path and the body. The host is always Pluggy's, so the
// key cannot be sent anywhere else.
import type { CredentialStore } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { truncateBytes } from "./memory/text.ts";

const PLUGGY_URL = "https://api.pluggy.ai";
/** Where the credentials file keeps them: an api_key credential, the secret as `key`. */
export const PLUGGY_CREDENTIAL = "pluggy";

export type PluggyAccess = { clientId: string; clientSecret: string; url?: string };

/** The API key lasts 2 hours; a fresh one is asked a little before. */
const KEY_MS = 110 * 60_000;
const TIMEOUT_MS = 30_000;
/** What the model gets of one answer, at most. Lists are paged: a smaller page fits. */
const ANSWER_BYTES = 60_000;

/** The credentials `bot pluggy` saved, if any. */
export async function pluggyAccess(store: CredentialStore): Promise<PluggyAccess | undefined> {
	const saved = await store.read(PLUGGY_CREDENTIAL);
	const clientId = saved?.type === "api_key" ? saved.env?.clientId : undefined;
	return saved?.type === "api_key" && saved.key && clientId ? { clientId, clientSecret: saved.key } : undefined;
}

/** An API key for these credentials; throws with Pluggy's answer when it refuses them. */
export async function pluggyKey(access: PluggyAccess): Promise<string> {
	const response = await fetch(new URL("/auth", access.url ?? PLUGGY_URL), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ clientId: access.clientId, clientSecret: access.clientSecret }),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	const text = await response.text();
	const key = response.ok ? (JSON.parse(text) as { apiKey?: unknown }).apiKey : undefined;
	if (typeof key !== "string") throw new Error(`a Pluggy recusou o client ID e o secret: HTTP ${response.status} ${text.slice(0, 300)}`);
	return key;
}

export function createPluggyExtension(access: PluggyAccess) {
	const base = new URL(access.url ?? PLUGGY_URL);
	let key: { value: string; until: number } | undefined;
	const apiKey = async (fresh: boolean) => {
		if (fresh || key === undefined || key.until <= Date.now()) key = { value: await pluggyKey(access), until: Date.now() + KEY_MS };
		return key.value;
	};
	const text = (t: string, isError = false) => ({ output: [{ type: "text" as const, text: t }], isError });

	const request = defineTool({
		name: "pluggy_request",
		description:
			"Chama a API HTTP da Pluggy (Open Finance), com as contas bancárias ligadas a ela: contas, saldos, transações, investimentos, cartões. A autenticação fica por conta do serviço. A documentação, feita para agentes, começa em https://docs.pluggy.ai/pt/llms.txt.",
		parameters: obj({
			method: oneOf(["GET", "POST", "PUT", "PATCH", "DELETE"]),
			path: str({ description: "O caminho com a query, como /accounts?itemId=…; o host é sempre o da API da Pluggy" }),
			body: opt(str({ description: "O corpo, em JSON" })),
		}),
		execute: async (args) => {
			const target = new URL(args.path, base);
			if (!args.path.startsWith("/") || target.origin !== base.origin) return text("Passe só o caminho, começando com /.", true);
			if (args.body !== undefined) {
				try {
					JSON.parse(args.body);
				} catch {
					return text("O corpo não é JSON válido.", true);
				}
			}
			const call = async (fresh: boolean) =>
				fetch(target, {
					method: args.method,
					headers: { "X-API-KEY": await apiKey(fresh), ...(args.body === undefined ? {} : { "content-type": "application/json" }) },
					body: args.body,
					signal: AbortSignal.timeout(TIMEOUT_MS),
				});
			let response = await call(false);
			// A key Pluggy dropped before its time: one more try with a new one.
			if (response.status === 401) response = await call(true);
			const body = await response.text();
			const cut = truncateBytes(body, ANSWER_BYTES);
			const note = cut === body ? "" : "\n(resposta cortada: peça uma página menor)";
			return text(`HTTP ${response.status}\n${cut}${note}`, !response.ok);
		},
	});

	return defineExtension({ name: "pluggy", tools: [request] });
}
