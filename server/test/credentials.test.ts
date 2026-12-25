// The files with secrets: the logins and the VM's own key.
import assert from "node:assert/strict";
import { chmod, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FileCredentialStore } from "../src/credentials.ts";
import { loadKey } from "../src/keys.ts";
import { atEnd, tempDir, until } from "./rig.ts";

const mode = async (path: string) => (await stat(path)).mode & 0o777;
const key = (value: string) => async () => ({ type: "api_key" as const, key: value });

describe("the logins", () => {
	it("stay in a 0600 file, and no write is lost, whoever writes", async (t) => {
		const dir = await tempDir(t);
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
		assert.equal(await mode(path), 0o600);
		await b.delete("counter");
		assert.equal(await a.read("counter"), undefined);
		assert.deepEqual(await readdir(join(dir, "sub")), ["credentials.json"]);
	});

	it("stay as they are when a change fails, gives nothing or is given up, and the next one goes on", async (t) => {
		const dir = await tempDir(t);
		const store = new FileCredentialStore(join(dir, "credentials.json"));
		await store.modify("a", key("1"));
		await assert.rejects(
			store.modify("a", async () => {
				throw new Error("sem rede");
			}),
			/sem rede/,
		);
		assert.deepEqual(await store.modify("a", async () => undefined), { type: "api_key", key: "1" });
		await assert.rejects(store.modify("a", key("2"), { signal: AbortSignal.abort() }), { name: "AbortError" });
		await store.delete("nenhum");
		assert.deepEqual(await store.read("a"), { type: "api_key", key: "1" });
		await store.modify("a", key("3"));
		assert.deepEqual(await store.read("a"), { type: "api_key", key: "3" });
		assert.deepEqual(await readdir(dir), ["credentials.json"]);
	});

	it("are never written over a file it cannot read", async (t) => {
		const path = join(await tempDir(t), "credentials.json");
		for (const text of ["", "{", "[]", "null", '"x"']) {
			await writeFile(path, text);
			const store = new FileCredentialStore(path);
			await assert.rejects(store.read("a"), text);
			await assert.rejects(store.modify("a", key("1")), text);
			assert.equal(await readFile(path, "utf8"), text);
		}
		// Nor over one this user cannot read, which is not the same as none.
		await chmod(path, 0o000);
		if (process.getuid?.() !== 0) await assert.rejects(new FileCredentialStore(path).modify("a", key("1")), { code: "EACCES" });
	});

	it("wait for who holds the lock, but not for a process that died with it", async (t) => {
		const path = join(await tempDir(t), "credentials.json");
		const store = new FileCredentialStore(path);
		await writeFile(`${path}.lock`, "1");
		await assert.rejects(store.modify("a", key("1"), { signal: AbortSignal.timeout(80) }), { name: "TimeoutError" });
		assert.equal(await store.read("a"), undefined);
		const old = new Date(Date.now() - 61_000);
		await utimes(`${path}.lock`, old, old);
		await store.modify("a", key("1"));
		assert.deepEqual(await store.read("a"), { type: "api_key", key: "1" });
	});

	it("run one renewal at a time, that may write them", async (t) => {
		const path = join(await tempDir(t), "credentials.json");
		const [a, b] = [new FileCredentialStore(path), new FileCredentialStore(path)];
		let inside = 0;
		const renew = (store: FileCredentialStore) =>
			store.exclusive("renew", async () => {
				assert.equal(++inside, 1);
				await store.modify("a", key("1"));
				inside--;
			});
		await Promise.all([renew(a), renew(b), renew(a)]);
		await assert.rejects(
			a.exclusive("renew", () => Promise.reject(new Error("sem rede"))),
			/sem rede/,
		);
		await renew(b);
	});

	it("tell when another process changed them", async (t) => {
		const path = join(await tempDir(t), "credentials.json");
		let heard = 0;
		atEnd(
			t,
			new FileCredentialStore(path).onChange(() => heard++),
		);
		await new FileCredentialStore(path).modify("a", key("1"));
		await until(() => heard > 0, "the change");
	});
});

describe("the VM's key", () => {
	it("is made once, in a 0600 file, and is the same ever after", async (t) => {
		const path = join(await tempDir(t), "sub", "noise.key");
		assert.throws(() => loadKey(path, false), { code: "ENOENT" });
		const made = loadKey(path, true);
		assert.equal(await mode(path), 0o600);
		assert.deepEqual(loadKey(path, true), made);
		assert.deepEqual(loadKey(path, false), made);
	});

	it("is never replaced: every phone would have to pair again", async (t) => {
		const path = join(await tempDir(t), "noise.key");
		await writeFile(path, "curta");
		assert.throws(() => loadKey(path, true), /32 bytes/);
		assert.equal(await readFile(path, "utf8"), "curta");
		await chmod(path, 0o000);
		if (process.getuid?.() !== 0) assert.throws(() => loadKey(path, true), { code: "EACCES" });
	});
});
