import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { FileCredentialStore } from "../src/credentials.ts";

it("keeps credentials in a 0600 file and serializes writes across stores", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bot-cred-"));
	try {
		const path = join(dir, "sub", "credentials.json");
		const a = new FileCredentialStore(path);
		const b = new FileCredentialStore(path); // another process, as far as the lock goes
		assert.equal(await a.read("openai-codex"), undefined);

		// Read-modify-write from two stores at once: no update may be lost.
		await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				(i % 2 ? a : b).modify("counter", async (current) => ({
					type: "api_key",
					key: String(Number((current as { key?: string } | undefined)?.key ?? 0) + 1),
				})),
			),
		);
		assert.deepEqual(await a.read("counter"), { type: "api_key", key: "20" });

		await a.modify("openai-codex", async () => ({ type: "oauth", access: "x", refresh: "y", expires: 1 }));
		assert.deepEqual(await b.list(), [
			{ providerId: "counter", type: "api_key" },
			{ providerId: "openai-codex", type: "oauth" },
		]);
		assert.equal((await stat(path)).mode & 0o777, 0o600);
		await b.delete("counter");
		assert.equal(await a.read("counter"), undefined);
		assert.deepEqual((await readdir(join(dir, "sub"))).sort(), ["credentials.json"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
