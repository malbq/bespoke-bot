// Signing in to a Google API as a service account, from the key file Google gives (OAuth 2.0 with a signed JWT).
import { createSign } from "node:crypto";

/** What we use of the key file. */
export type ServiceAccount = { project_id: string; client_email: string; private_key: string; token_uri: string };

/** An access token, good for an hour. `scope` is the last part of Google's address for it. */
export async function googleToken(account: ServiceAccount, scope: "firebase.messaging" | "androidpublisher"): Promise<string> {
	const { client_email, private_key, token_uri } = account;
	const now = Math.floor(Date.now() / 1000);
	const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const claims = { iss: client_email, scope: `https://www.googleapis.com/auth/${scope}`, aud: token_uri, iat: now, exp: now + 3600 };
	const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}`;
	const assertion = `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(private_key, "base64url")}`;
	const response = await fetch(token_uri, {
		method: "POST",
		body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
		signal: AbortSignal.timeout(10_000),
	});
	// The answer to a good request is the secret itself, so only the status goes in the error.
	if (!response.ok) throw new Error(`Google login: ${response.status}`);
	return ((await response.json()) as { access_token: string }).access_token;
}
