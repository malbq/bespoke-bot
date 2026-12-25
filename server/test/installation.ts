// A whole installation in a temporary folder, as people have it: the service, the `bot` command and the chat are programs
// of their own, on the real network of this machine. Only the internet is the test's (`internet` of servers.ts).
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { atEnd, tempDir, until } from "./rig.ts";
import { internet as fakeInternet } from "./servers.ts";

const SERVER = join(import.meta.dirname, "..");
const program = (path: string) => ["--import", join(import.meta.dirname, "reroute.ts"), join(SERVER, path)];

/** A program running, and what it wrote so far. */
export class Program {
	screen = "";
	readonly #child: ChildProcess;
	/** How it ended: its code, or the signal that killed it. */
	readonly ended: Promise<number | string | null>;
	#read = 0;

	constructor(t: TestContext, command: string, args: string[], env: Record<string, string | undefined>) {
		// The channel closes when this process ends, however it does, and `reroute.ts` then ends the program.
		this.#child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe", ...(command === process.execPath ? ["ipc" as const] : [])] });
		const more = (chunk: Buffer) => {
			this.screen += chunk;
		};
		this.#child.stdout?.on("data", more);
		this.#child.stderr?.on("data", more);
		this.ended = new Promise((resolve, reject) => {
			this.#child.on("error", reject);
			this.#child.on("close", (code, signal) => resolve(signal ?? code));
		});
		atEnd(t, async () => {
			this.#child.kill("SIGKILL");
			await this.ended;
		});
	}

	/** Waits until it writes this, after what the last call found. Fails at once when it ended without it. */
	async says(what: RegExp): Promise<RegExpExecArray> {
		const written = () => stripVTControlCharacters(this.screen).replaceAll("\r", "").slice(this.#read);
		let over = false;
		void this.ended.then(() => {
			over = true;
		});
		const found = await until(() => what.exec(written()) ?? (over && null), String(what)).catch(() => null);
		if (found === null) throw new Error(`no ${what} in what it wrote:\n${written()}`);
		this.#read += found.index + found[0].length;
		return found;
	}

	type(line: string) {
		this.#child.stdin?.write(`${line}\n`);
	}

	/** Ends it as systemd does, as a crash does, or as Ctrl+C does. */
	async stop(signal: "SIGTERM" | "SIGKILL" | "SIGINT" = "SIGTERM") {
		this.#child.kill(signal);
		return await this.ended;
	}
}

/** `path`: the folder of its data, to have one again after something happened to it. */
export async function installation(t: TestContext, path?: string) {
	const data = path ?? (await tempDir(t));
	const files = join(data, "dropbox");
	await mkdir(files, { recursive: true });
	const internet = await fakeInternet(t);
	// The port where a login waits for the browser is always the same: each installation has an address of its own.
	const loopback = `127.${randomInt(1, 255)}.${randomInt(255)}.${randomInt(1, 255)}`;
	// None of this shell's settings: only these.
	const env: Record<string, string | undefined> = {
		PATH: process.env.PATH,
		BOT_DATA: data,
		BOT_LISTEN: "127.0.0.1:0",
		BOT_FILES: files,
		BOT_PUBLIC_URL: "wss://bot.example.com",
		TEST_INTERNET: internet.url,
		PI_OAUTH_CALLBACK_HOST: loopback,
		// Of the paid API: never used, not even with no login.
		OPENAI_API_KEY: "sk-paga",
		// Programs start twice as fast with the modules already compiled.
		NODE_COMPILE_CACHE: join(tmpdir(), "bot-test-cache"),
	};
	const run = (path: string, args: string[] = [], more: typeof env = {}) =>
		new Program(t, process.execPath, [...program(path), ...args], { ...env, ...more });

	/** The service, ready for connections. */
	const serve = async () => {
		const service = run("src/main.ts");
		const [, port] = await service.says(/^bot up on 127\.0\.0\.1:(\d+)/m);
		env.BOT_URL = `ws://127.0.0.1:${port}`;
		env.BOT_PUBLIC_URL = env.BOT_URL;
		return service;
	};
	/** Runs `bot` to its end: what it printed; if it failed, after its code, and then what went wrong. */
	const bot = (...args: string[]) =>
		new Promise<string>((resolve) =>
			execFile(process.execPath, [...program("src/cli.ts"), ...args], { env }, (error, stdout, stderr) =>
				resolve(error === null ? stdout : `${error.code}: ${stdout}${stderr}`),
			),
		);
	return {
		...{ data, files, internet, env, serve, bot },
		/** The service with other settings, or `bot`, still running. */
		start: {
			service: (more: Record<string, string | undefined>) => run("src/main.ts", [], more),
			bot: (...args: string[]) => run("src/cli.ts", args),
		},
		/** `bot` in a terminal of its own, answering each question as it comes; gives back all the screen showed. */
		terminal: async (command: string, answers: (string | ((screen: string) => string))[] = []) => {
			const line = [process.execPath, ...program("src/cli.ts")].join(" ");
			const it = new Program(t, "script", ["-qec", `${line} ${command}`, "/dev/null"], env);
			for (const answer of answers) {
				// A question ends in a space, and the terminal waits for its answer.
				await it.says(/\S $/);
				it.type(typeof answer === "string" ? answer : answer(it.screen));
			}
			await it.ended;
			return it.screen;
		},
		/** Someone in the chat, on a terminal (`npm run chat`): with a new code of `bot pair`, this one, or the device they had. */
		join: async (name: string, how: "pair" | "again" | `${number}-${number}` = "pair") => {
			const code = how === "again" ? [] : [how === "pair" ? (/Código: (\S+)\./.exec(await bot("pair"))?.[1] ?? "no code") : how];
			const chat = run("scripts/chat.ts", [name, ...code]);
			await chat.says(/conectado/);
			await chat.says(/\(no chat: .*\)/);
			return chat;
		},
		/** Signs in to ChatGPT, with a browser that reaches the command by itself. */
		login: async (answer?: Record<string, string>) => {
			const command = run("src/cli.ts", ["login"]);
			const [address] = await command.says(/https:\S+\/authorize\S+/);
			await fetch(internet.authorize(address, answer).replace("127.0.0.1", loopback));
			return { ended: await command.ended, screen: command.screen };
		},
	};
}
