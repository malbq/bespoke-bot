// Sends the app to Google Play's internal test, from where the Play Store updates people's phones. Used by
// deploy/app.sh:  node play.ts <service account's key> <app.aab> <applicationId> [--validate]
// `--validate`: Google checks everything, and nothing is published.
import { readFileSync } from "node:fs";
import { googleToken } from "../src/google.ts";

const [keyPath = "", bundle = "", app = "", mode] = process.argv.slice(2);
const API = "https://androidpublisher.googleapis.com";
const token = await googleToken(JSON.parse(readFileSync(keyPath, "utf8")), "androidpublisher");

async function call<T>(method: string, path: string, body?: { type: string; data: BodyInit }): Promise<T> {
	const response = await fetch(`${API}${path}`, {
		method,
		headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": body.type } : {}) },
		...(body ? { body: body.data } : {}),
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`Google Play ${response.status}: ${text.slice(0, 1000)}`);
	return (text === "" ? {} : JSON.parse(text)) as T;
}

// An edit is a draft of the whole app: nothing changes until its commit.
const edits = `/androidpublisher/v3/applications/${app}/edits`;
const { id } = await call<{ id: string }>("POST", edits);
const { versionCode } = await call<{ versionCode: number }>("POST", `/upload${edits}/${id}/bundles?uploadType=media`, {
	type: "application/octet-stream",
	data: readFileSync(bundle),
});
const release = { versionCodes: [String(versionCode)], status: "completed" };
await call("PUT", `${edits}/${id}/tracks/internal`, {
	type: "application/json",
	data: JSON.stringify({ track: "internal", releases: [release] }),
});
if (mode === "--validate") {
	await call("POST", `${edits}/${id}:validate`);
	await call("DELETE", `${edits}/${id}`);
	console.log(`o Google Play aceitaria a versão ${versionCode}; nada foi publicado`);
} else {
	await call("POST", `${edits}/${id}:commit`);
	console.log(`no teste interno do Google Play: versão ${versionCode}`);
}
