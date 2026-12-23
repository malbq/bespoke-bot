#!/usr/bin/env node
// The `bot` command, for the person who runs the VM. It opens the same files as the service, never the Harness.
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { ChatLog } from "./chatlog.ts";
import { loadConfig } from "./config.ts";
import { FileCredentialStore } from "./credentials.ts";
import { openDb } from "./db.ts";
import { loadKey } from "./keys.ts";
import { PROVIDER, subscriptionModels } from "./models.ts";
import { pairingLink } from "./pairing.ts";
import { hasDeviceLogin, signIn } from "./service-login.ts";
import { METHODS, type Service, Services, serverTools } from "./services.ts";
import { stats } from "./stats.ts";
import { formatTime } from "./time.ts";

const USAGE = `uso: bot <comando>
  login              entra na assinatura do ChatGPT (código de aparelho, sem navegador na VM)
  logout             apaga o login do ChatGPT
  service add <nome>          liga um serviço de fora ao bot: pergunta o endereço e o token, sem mostrá-lo, ou
                              entra pelo navegador. Se já existe, troca só o token ou o login
  service list                lista os serviços ligados, sem os tokens
  service tools <nome>        lista o que o serviço oferece e o que está liberado para o bot
  service allow <nome> <…>    troca o que está liberado: ferramentas (MCP) ou métodos HTTP (API)
  service about <nome> <texto>  troca a descrição do serviço, que o bot lê em toda resposta
  service remove <nome>       desliga o serviço e apaga o token
  pair [pessoa]      mostra o QR Code de pareamento, que vale 10 minutos e uma vez: para alguém novo, que escreve o
                     nome no app, ou para outro aparelho da pessoa (nome ou id)
  devices            lista as pessoas e os aparelhos pareados
  revoke <id>        revoga um aparelho
  stats [dias]       mostra uso, custo, cache, tempos, compactações e erros (padrão: 7 dias)
  help               mostra esta ajuda`;

const config = loadConfig();
const [command, ...args] = process.argv.slice(2);

async function withChatLog<T>(work: (chatlog: ChatLog) => Promise<T>): Promise<T> {
	const db = await openDb(config.dbPath);
	try {
		return await work(new ChatLog(db));
	} finally {
		await db.close();
	}
}

/**
 * Asks each thing on the terminal, one line each. `secret` shows nothing while it is typed or pasted: the terminal does
 * the echo, not readline (`terminal: false`), so `stty` can turn it off.
 */
async function asking<T>(work: (ask: (question: string) => Promise<string>, secret: (question: string) => Promise<string>) => Promise<T>) {
	const input = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
	const echo = (on: boolean) => process.stdin.isTTY && spawnSync("stty", [on ? "echo" : "-echo"], { stdio: "inherit" });
	const ask = async (question: string) => (await input.question(question)).trim();
	try {
		return await work(ask, async (question) => {
			echo(false);
			const answer = await ask(question);
			echo(true);
			console.log("");
			return answer;
		});
	} finally {
		echo(true);
		input.close();
	}
}

async function service([action, name = "", ...rest]: string[]) {
	const services = new Services(new FileCredentialStore(config.credentialsPath));
	if (action === "list") {
		const all = await services.all();
		if (all.length === 0) console.log("Nenhum serviço ligado.");
		for (const s of all) console.log(`${s.name}  ${s.kind}  ${s.url}\n    ${s.about}\n    liberado: ${s.allow.join(" ") || "nada"}`);
		return;
	}
	if (!["add", "tools", "allow", "about", "remove"].includes(action ?? "") || !/^[a-z0-9-]+$/.test(name))
		throw new Error(
			"uso: bot service add|tools|allow|about|remove <nome>, ou bot service list; o nome só tem letras minúsculas, números e hífen",
		);
	const saved = await services.get(name);
	if (action === "add") {
		const next = await asking(async (ask, secret): Promise<Service> => {
			let base: Omit<Service, "secret" | "login">;
			if (saved !== undefined) {
				base = saved;
				console.log(`${name} já existe: só a entrada muda.`);
			} else {
				const url = await ask("Endereço (https://…): ");
				if (!URL.canParse(url) || new URL(url).protocol !== "https:") throw new Error("o endereço precisa começar com https://");
				const kind = /^s/i.test(await ask("É um servidor MCP, feito para assistentes de IA? (s/n) ")) ? "mcp" : "api";
				const about = await ask("Para que serve (o bot lê isto): ");
				base = { name, kind, url, about, header: "Authorization", prefix: "Bearer ", allow: kind === "api" ? ["GET"] : [] };
			}
			const { login: _, ...service } = { login: undefined, ...base };
			const byCode = base.kind === "mcp" && (await hasDeviceLogin(base.url));
			const token = await secret(`Token (não aparece na tela${byCode ? "; vazio para entrar pelo navegador" : ""}): `);
			if (token === "" && !byCode) throw new Error("falta o token");
			if (token === "") {
				const login = await signIn(base.url, (address, code, minutes) =>
					console.log(`Abra ${address} em qualquer aparelho e confirme o código ${code} (vale ${minutes} min). Esperando…`),
				);
				return { ...service, secret: "", login };
			}
			if (saved !== undefined || base.kind === "mcp") return { ...service, secret: token };
			const header = (await ask("Cabeçalho do token [Authorization]: ")) || "Authorization";
			return { ...service, secret: token, header, prefix: header.toLowerCase() === "authorization" ? "Bearer " : "" };
		});
		await services.save(next);
		if (next.kind === "mcp") {
			try {
				const tools = await serverTools(services, next);
				// A new server starts with the tools it says only read.
				if (saved === undefined) next.allow = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
			} catch (error) {
				// Refused: what was there before comes back.
				await (saved === undefined ? services.remove(name) : services.save(saved));
				throw error;
			}
			await services.update(name, { allow: next.allow });
		}
		console.log(
			`Guardado; o bot já pode usar. Liberado: ${next.allow.join(" ") || "nada ainda"}. Para ver e mudar: bot service tools ${name}`,
		);
		return;
	}
	if (saved === undefined) throw new Error(`não há serviço ${name}; veja bot service list`);
	if (action === "remove") {
		await services.remove(name);
		console.log("Desligado, e o token foi apagado daqui. Cancele-o também no site do serviço.");
		return;
	}
	if (action === "about") {
		const about = rest.join(" ").trim();
		if (about === "") throw new Error(`falta o texto: bot service about ${name} '<texto>'`);
		await services.update(name, { about });
		console.log("Trocada; vale já na próxima resposta.");
		return;
	}
	const offered =
		saved.kind === "mcp"
			? (await serverTools(services, saved)).map((t) => ({
					name: t.name,
					about: `${t.annotations?.readOnlyHint === true ? "[só leitura] " : ""}${(t.description ?? t.title ?? "").split("\n")[0]}`,
				}))
			: METHODS.map((m) => ({ name: m as string, about: m === "GET" ? "[só leitura]" : "" }));
	if (action === "allow") {
		const unknown = rest.filter((r) => !offered.some((o) => o.name === r));
		if (unknown.length > 0) throw new Error(`${name} não oferece: ${unknown.join(" ")}`);
		saved.allow = rest;
		await services.update(name, { allow: rest });
	}
	for (const o of offered) console.log(`${saved.allow.includes(o.name) ? "✓" : " "} ${o.name}  ${o.about}`);
}

const when = (ts: number | null) => (ts === null ? "-" : formatTime(ts));

switch (command) {
	case "login": {
		const models = subscriptionModels(config.credentialsPath);
		const controller = new AbortController();
		process.on("SIGINT", () => controller.abort());
		await models.login(PROVIDER, "oauth", {
			signal: controller.signal,
			prompt: async (prompt) => {
				// Headless VM: always the device code flow.
				if (prompt.type === "select") {
					const option = prompt.options.find((o) => /device/i.test(o.id)) ?? prompt.options[0];
					if (option === undefined) throw new Error("login offered no way in");
					return option.id;
				}
				throw new Error(`login asked for input this command cannot give: ${prompt.message}`);
			},
			notify: (event) => {
				if (event.type === "device_code") {
					console.log(`Abra ${event.verificationUri} em qualquer aparelho e digite o código: ${event.userCode}`);
					if (event.expiresInSeconds) console.log(`(vale por ${Math.round(event.expiresInSeconds / 60)} minutos)`);
				} else if (event.type === "auth_url") console.log(`Abra: ${event.url}`);
				else console.log(event.message);
			},
		});
		console.log("Login feito. O serviço usa o token na próxima mensagem; não precisa reiniciar.");
		break;
	}
	case "service":
		await service(args);
		break;
	case "logout":
		await subscriptionModels(config.credentialsPath).logout(PROVIDER);
		console.log("Login apagado.");
		break;
	case "pair": {
		const which = args.join(" ");
		const { code, name } = await withChatLog(async (chatlog) => {
			if (which === "") return { code: await chatlog.createPairingCode(), name: undefined };
			const person = await chatlog.person(/^\d+$/.test(which) ? Number(which) : which);
			if (person === undefined) throw new Error(`ninguém se chama ${which}; veja bot devices`);
			return { code: await chatlog.createPairingCode(person.id), name: person.name };
		});
		console.log(name === undefined ? "Para alguém novo, que escreve o nome no app:" : `Para outro aparelho de ${name}:`);
		if (config.publicUrl === undefined) console.log("(sem BOT_PUBLIC_URL, não há QR Code; o código serve ao npm run chat)");
		else {
			const link = pairingLink(config.publicUrl, loadKey(config.keyPath, true).publicKey, code);
			const qr = spawnSync("qrencode", ["-t", "ANSIUTF8", "-m", "2", link], { encoding: "utf8" });
			if (qr.status !== 0) console.log("(sem o qrencode, não há QR Code: apt install qrencode)");
			else console.log(qr.stdout);
			console.log(`Link, para colar no app: ${link}`);
		}
		console.log(`Código: ${code}. Vale 10 minutos, uma vez.`);
		break;
	}
	case "devices":
		await withChatLog(async (chatlog) => {
			const people = new Map((await chatlog.people()).map((p) => [p.id, p.name]));
			const devices = await chatlog.devices();
			if (people.size === 0) return console.log("Ninguém pareado.");
			for (const [id, name] of people) {
				console.log(`${id}  ${name}`);
				for (const d of devices.filter((d) => d.person === id)) {
					const state = d.revoked_at === null ? "ativo" : `revogado ${when(d.revoked_at)}`;
					console.log(`    aparelho ${d.id}  pareado ${when(d.created_at)}  visto ${when(d.last_seen_at)}  ${state}`);
				}
			}
		});
		break;
	case "revoke": {
		const id = args[0];
		if (!id) throw new Error("uso: bot revoke <id>");
		const done = await withChatLog((chatlog) => chatlog.revokeDevice(id));
		console.log(done ? "Revogado. A conexão aberta cai em até 30 s." : "Nenhum aparelho ativo com esse id.");
		break;
	}
	case "stats": {
		const days = Number(args[0] ?? 7);
		if (!(days > 0)) throw new Error("uso: bot stats [dias]");
		const db = await openDb(config.dbPath);
		try {
			console.log(await stats(db, days));
		} finally {
			await db.close();
		}
		break;
	}
	default:
		console.log(USAGE);
		process.exitCode = command === undefined || command === "help" ? 0 : 2;
}
