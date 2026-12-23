// Signing in to an MCP server without a browser on this machine: the OAuth device flow (RFC 8628). The person opens an
// address on any device and confirms a code; no password or token passes through here. `pi-mcp` finds the server's login
// and renews the tokens later, but does not have this flow.
import { discoverOAuthServerInfo, type McpOAuthState, type OAuthTokens, registerClient } from "@earendil-works/pi-mcp/oauth";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

type DeviceCode = {
	device_code: string;
	user_code: string;
	verification_uri: string;
	verification_uri_complete?: string;
	expires_in: number;
	interval?: number;
};

/** The server's login, when it has one that works with a code; undefined when it only takes a token. */
async function deviceLogin(serverUrl: string) {
	const info = await discoverOAuthServerInfo(serverUrl).catch(() => undefined);
	const metadata = info?.authorizationServerMetadata;
	const endpoint = metadata?.device_authorization_endpoint;
	if (info === undefined || metadata === undefined || typeof endpoint !== "string") return undefined;
	const { protocol, hostname } = new URL(endpoint);
	if (protocol !== "https:" && hostname !== "127.0.0.1") return undefined;
	return { info, metadata, endpoint };
}

export const hasDeviceLogin = async (serverUrl: string) => (await deviceLogin(serverUrl)) !== undefined;

/** Signs in: `show` tells the person where to go and with which code. Throws when they refuse or the code expires. */
export async function signIn(serverUrl: string, show: (address: string, code: string, minutes: number) => void): Promise<McpOAuthState> {
	const login = await deviceLogin(serverUrl);
	if (login === undefined) throw new Error("este serviço não tem login por código; use um token");
	const { info, metadata, endpoint } = login;
	const client = await registerClient(info.authorizationServerUrl, {
		metadata,
		clientMetadata: {
			client_name: "Bot",
			// Servers ask for one even when the flow never redirects.
			redirect_uris: ["http://127.0.0.1/callback"],
			grant_types: [DEVICE_GRANT, "authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		},
	});
	const post = async (url: string, form: Record<string, string>) => {
		const response = await fetch(url, {
			method: "POST",
			redirect: "error",
			headers: { accept: "application/json" },
			body: new URLSearchParams({
				client_id: client.client_id,
				...(client.client_secret === undefined ? {} : { client_secret: client.client_secret }),
				...(info.resourceMetadata === undefined ? {} : { resource: info.resourceMetadata.resource }),
				...form,
			}),
			signal: AbortSignal.timeout(30_000),
		});
		const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
		return { ok: response.ok, status: response.status, body };
	};
	const refusal = (what: string, r: { status: number; body: Record<string, unknown> }) =>
		new Error(`${what}: ${r.body.error_description ?? r.body.error ?? `HTTP ${r.status}`}`);

	const scope = (info.resourceMetadata?.scopes_supported ?? metadata.scopes_supported ?? []).join(" ");
	const started = await post(endpoint, scope === "" ? {} : { scope });
	if (!started.ok) throw refusal("o login não começou", started);
	const device = started.body as DeviceCode;
	show(device.verification_uri_complete ?? device.verification_uri, device.user_code, Math.round(device.expires_in / 60));

	let wait = device.interval ?? 5;
	const end = Date.now() + device.expires_in * 1000;
	while (Date.now() < end) {
		await new Promise((resolve) => setTimeout(resolve, wait * 1000));
		const asked = await post(metadata.token_endpoint, { grant_type: DEVICE_GRANT, device_code: device.device_code });
		if (asked.ok && typeof asked.body.access_token === "string") {
			const tokens = asked.body as unknown as OAuthTokens;
			return {
				serverUrl,
				clientInformation: client,
				tokens,
				...(tokens.expires_in === undefined ? {} : { tokensExpireAt: Date.now() + tokens.expires_in * 1000 }),
				discovery: info,
			};
		}
		if (asked.body.error === "slow_down") wait += 5;
		else if (asked.body.error !== "authorization_pending") throw refusal("o login não foi aceito", asked);
	}
	throw new Error("o código venceu; comece de novo");
}
