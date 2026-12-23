// pi-ai credentials in one JSON file, so the ChatGPT token the service refreshes survives restarts.
// `bot login` (another process) and the service both write it: every modify re-reads the file under a lock file, and
// writes go to a temporary file renamed over the old one, so a reader never sees half a file. Mode 0600.
import { randomBytes } from "node:crypto";
import { mkdirSync, watch } from "node:fs";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

type FileShape = Record<string, Credential>;

const LOCK_STALE_MS = 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class FileCredentialStore implements CredentialStore {
	readonly path: string;
	#queue: Promise<unknown> = Promise.resolve();

	constructor(path: string) {
		this.path = path;
	}

	async read(providerId: string): Promise<Credential | undefined> {
		return (await this.#load())[providerId];
	}

	async list(): Promise<readonly CredentialInfo[]> {
		return Object.entries(await this.#load()).map(([providerId, c]) => ({ providerId, type: c.type }));
	}

	modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		return this.#serialized(async () => {
			const all = await this.#load();
			const next = await fn(all[providerId]);
			if (next === undefined) return all[providerId];
			all[providerId] = next;
			await this.#save(all);
			return next;
		}, options);
	}

	delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
		return this.#serialized(async () => {
			const all = await this.#load();
			if (!(providerId in all)) return;
			delete all[providerId];
			await this.#save(all);
		}, options);
	}

	/** Calls `listener` after each write, by any process, until the function returned is called. */
	onChange(listener: () => void): () => void {
		// The folder, not the file: each write puts a new file in its place.
		mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
		const watcher = watch(dirname(this.path), { persistent: false }, (_event, name) => {
			if (name === basename(this.path)) listener();
		});
		return () => watcher.close();
	}

	/** Runs `work` while no other process runs one of the same name. Apart from the file's own lock: `work` may write it. */
	async exclusive<T>(name: string, work: () => Promise<T>): Promise<T> {
		const release = await this.#lock(undefined, `${this.path}.${name}.lock`);
		try {
			return await work();
		} finally {
			await release();
		}
	}

	/** One write at a time in this process, and across processes through `<path>.lock`. */
	#serialized<T>(work: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
		const run = this.#queue.then(async () => {
			const release = await this.#lock(options?.signal);
			try {
				return await work();
			} finally {
				await release();
			}
		});
		this.#queue = run.catch(() => undefined);
		return run;
	}

	async #lock(signal: AbortSignal | undefined, lockPath = `${this.path}.lock`): Promise<() => Promise<void>> {
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
		for (;;) {
			signal?.throwIfAborted();
			try {
				const handle = await open(lockPath, "wx", 0o600);
				await handle.writeFile(String(process.pid));
				await handle.close();
				return () => unlink(lockPath).catch(() => undefined);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				// A process that died holding the lock leaves the file; take it over once it is old.
				const info = await stat(lockPath).catch(() => undefined);
				if (info !== undefined && Date.now() - info.mtimeMs > LOCK_STALE_MS) await unlink(lockPath).catch(() => undefined);
				else await sleep(50);
			}
		}
	}

	async #load(): Promise<FileShape> {
		let text: string;
		try {
			text = await readFile(this.path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw error;
		}
		const parsed = JSON.parse(text) as unknown;
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${this.path}: not a JSON object`);
		return parsed as FileShape;
	}

	async #save(all: FileShape) {
		const tmp = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
		try {
			await writeFile(tmp, `${JSON.stringify(all, null, "\t")}\n`, { mode: 0o600, flag: "wx" });
			const handle = await open(tmp, "r+");
			await handle.sync();
			await handle.close();
			await rename(tmp, this.path);
		} catch (error) {
			await unlink(tmp).catch(() => undefined);
			throw error;
		}
	}
}
