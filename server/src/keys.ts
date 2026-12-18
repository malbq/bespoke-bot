// The VM's static Noise key: 32 raw bytes in a 0600 file, created on first use. Its public half goes in the app.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { generateKeyPair, type KeyPair, keyPairFromPrivate } from "./noise.ts";

export function loadKey(path: string, create: boolean): KeyPair {
	try {
		return keyPairFromPrivate(readFileSync(path));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !create) throw error;
	}
	const key = generateKeyPair();
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	// "wx": two processes starting at once must not end up with two keys.
	try {
		writeFileSync(path, key.privateKey, { mode: 0o600, flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return keyPairFromPrivate(readFileSync(path));
		throw error;
	}
	return key;
}
