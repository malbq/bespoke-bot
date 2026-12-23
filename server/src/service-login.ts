// Signing in to an MCP server without a browser on this machine. Best is a code, confirmed on any device (the OAuth
// device flow, RFC 8628, which `pi-mcp` does not have). Otherwise the person signs in on their browser, which ends on an
// address of their own machine where nothing answers, and pastes that address here. `pi-mcp` finds the server's login and
// renews the tokens later.
import {
	completeMcpSignIn,
	discoverOAuthServerInfo,
	type McpOAuthState,
	type OAuthTokens,
	registerClient,
	responseFromRedirectUrl,
	startMcpSignIn,
} from "@earendil-works/pi-mcp/oauth";

/** Where the browser ends. Nothing listens there: only the address matters. */
const REDIRECT_URL = "http://127.0.0.1:47111/callback";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

type DeviceCode = {
	device_code: string;
	user_code: string;
	verification_uri: string;
	verification_uri_complete?: string;
	expires_in: number;
	interval?: number;
};

/** Whether a secret may go to this address: nobody between here and there reads it. */
export const isPrivate = (url: string) =>
	URL.canParse(url) && (new URL(url).protocol === "https:" || new URL(url).hostname === "127.0.0.1");

/** How to sign in to this server; undefined when it only takes a token. */
export async function findLogin(serverUrl: string) {
	const info = await discoverOAuthServerInfo(serverUrl).catch(() => undefined);
	const metadata = info?.authorizationServerMetadata;
	if (info === undefined || metadata === undefined) return undefined;
	const device = metadata.device_authorization_endpoint;
	const registers = metadata.registration_endpoint !== undefined;
	return {
		serverUrl,
		info,
		metadata,
		/** Where a code comes from. A server that takes only clients made by hand may refuse them for this, as Google does. */
		codes: registers && typeof device === "string" && isPrivate(device) ? device : undefined,
		/** Whether the bot registers itself; otherwise the person makes a client on the service's site. */
		registers,
		scopes: info.resourceMetadata?.scopes_supported ?? metadata.scopes_supported ?? [],
	};
}
type Login = NonNullable<Awaited<ReturnType<typeof findLogin>>>;

/** Signs in on a browser: `visit` sends the person to an address, and gives back the one where the browser ended. */
export async function signInByBrowser(
	{ serverUrl }: Login,
	settings: { clientId?: string; clientSecret?: string; scope?: string },
	visit: (address: string) => Promise<string>,
): Promise<McpOAuthState> {
	let state: McpOAuthState | undefined;
	const store = {
		load: () => state,
		save: (next: McpOAuthState) => {
			state = next;
		},
		withRefreshLock: <T>(work: () => Promise<T>) => work(),
	};
	const options = { serverUrl, store, settings, redirectUrl: REDIRECT_URL, clientName: "Bot" };
	const started = await startMcpSignIn(options);
	if (started.kind !== "redirect") throw new Error("o login não começou");
	const response = responseFromRedirectUrl(await visit(started.authorizationUrl), started);
	await completeMcpSignIn({ ...options, authorization: started, response });
	if (state?.tokens === undefined) throw new Error("o login não foi aceito");
	const { clientId: client_id, clientSecret: client_secret } = settings;
	// With its own client, the state has only the tokens; renewing them needs both.
	return client_id === undefined ? state : { ...state, clientInformation: { client_id, ...(client_secret && { client_secret }) } };
}

/** Signs in with a code: `show` tells the person where to go and which one. Throws when they refuse or it expires. */
export async function signInByCode(
	{ serverUrl, info, metadata, codes, scopes }: Login,
	show: (address: string, code: string, minutes: number) => void,
): Promise<McpOAuthState> {
	if (codes === undefined) throw new Error("este serviço não tem login por código");
	const client = await registerClient(info.authorizationServerUrl, {
		metadata,
		clientMetadata: {
			client_name: "Bot",
			// Servers ask for one even when the flow never redirects.
			redirect_uris: [REDIRECT_URL],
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

	const started = await post(codes, scopes.length === 0 ? {} : { scope: scopes.join(" ") });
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
