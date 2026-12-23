// The app's installer, for someone without it: `bot app` shows a link, as a QR Code, that works for an hour. The link
// carries its own proof, made from the VM's key, so the CLI and the service share nothing else, and nobody finds the file
// without one.
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { KeyPair } from "./noise.ts";

const VALID_MS = 3_600_000;

function proof(key: KeyPair, until: string) {
	// Not the key itself: that one is only for Noise.
	const secret = Buffer.from(hkdfSync("sha256", key.privateKey, "", "bot app download", 32));
	return createHmac("sha256", secret).update(until).digest("base64url");
}

/** The link to the installer, at the address the apps connect to (`wss://…`). */
export function downloadLink(publicUrl: string, key: KeyPair, now = Date.now()) {
	const until = String(now + VALID_MS);
	const url = new URL(publicUrl.replace(/^ws/, "http"));
	url.pathname = `/app/${until}.${proof(key, until)}`;
	return url.href;
}

/** Whether this path came from a link that still works. */
export function isDownload(path: string, key: KeyPair, now = Date.now()) {
	const [, until = "", given = ""] = /^\/app\/(\d{1,16})\.([\w-]{43})$/.exec(path) ?? [];
	return Number(until) > now && timingSafeEqual(Buffer.from(given), Buffer.from(proof(key, until)));
}
