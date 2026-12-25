#!/usr/bin/env node
// The `bot` command, for the person who runs the VM. It opens the same files as the service, never the Harness.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { backup, createBackupKey, hasBackupKey } from "./backup.ts";
import { ChatLog } from "./chatlog.ts";
import { loadConfig } from "./config.ts";
import { FileCredentialStore } from "./credentials.ts";
import { openDb } from "./db.ts";
import { downloadLink } from "./download.ts";
import { loadKey } from "./keys.ts";
import { PROVIDER, subscriptionModels } from "./models.ts";
import { Obs } from "./obs.ts";
import { pairingLink } from "./pairing.ts";
import { findLogin, isPrivate, signInByBrowser, signInByCode } from "./service-login.ts";
import { type Service, Services, serverTools } from "./services.ts";
import { stats } from "./stats.ts";
import { formatTime } from "./time.ts";

const USAGE = `uso: bot <comando>
  login              entra na assinatura do ChatGPT (código de aparelho, sem navegador na VM)
  logout             apaga o login do ChatGPT
  service add <nome>          liga um servidor MCP ao bot: pergunta o endereço e o token, sem mostrá-lo, ou
                              entra pelo navegador. Se já existe, troca só o token ou o login
  service list                lista os serviços ligados, sem os tokens
  service tools <nome>        lista as ferramentas do serviço e marca as que o bot pode usar
  service allow <nome> <…>    troca as ferramentas que o bot pode usar
  service about <nome> <texto>  troca a descrição do serviço, que o bot lê em toda resposta
  service remove <nome>       desliga o serviço e apaga o token
  pair [pessoa]      mostra o QR Code de pareamento, que vale 10 minutos e uma vez: para alguém novo, que escreve o
                     nome no app, ou para outro aparelho da pessoa (nome ou id)
  app                mostra o QR Code para baixar o app, que vale 1 hora
  devices            lista as pessoas e os aparelhos pareados
  revoke <id>        revoga um aparelho
  stats [dias]       mostra uso, custo, cache, tempos, compactações e erros (padrão: 7 dias)
  backup             guarda no Dropbox uma cópia cifrada do banco, das chaves e dos anexos (roda todo dia)
  backup key         cria a chave do backup e mostra a parte secreta uma vez, para você guardar
  help               mostra esta ajuda`;

// A person reads this: what went wrong, without the code around it.
process.on("uncaughtException", (error) => {
	console.error(`bot: ${error.message}`);
	process.exit(1);
});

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

const released = (s: Service) => s.tools.map((t) => t.name).join(" ") || "nada";

async function service([action, name = "", ...rest]: string[]) {
	const services = new Services(new FileCredentialStore(config.credentialsPath));
	if (action === "list") {
		const all = await services.all();
		if (all.length === 0) console.log("Nenhum serviço ligado.");
		for (const s of all) console.log(`${s.name}  ${s.url}\n    ${s.about}\n    liberado: ${released(s)}`);
		return;
	}
	if (!["add", "tools", "allow", "about", "remove"].includes(action ?? "") || !/^[a-z0-9-]+$/.test(name))
		throw new Error(
			"uso: bot service add|tools|allow|about|remove <nome>, ou bot service list; o nome só tem letras minúsculas, números e hífen",
		);
	const saved = await services.get(name);
	if (action === "add") {
		const next = await asking(async (ask, secret): Promise<Service> => {
			let base = saved;
			if (base !== undefined) console.log(`${name} já existe: só a entrada muda.`);
			else {
				const url = await ask("Endereço do servidor MCP (https://…): ");
				if (!isPrivate(url)) throw new Error("o endereço precisa começar com https://");
				const about = await ask("O que o bot deve saber sobre ele (opcional): ");
				base = { name, url, about, secret: "", tools: [] };
			}
			const { login: _, ...service } = base;
			const found = await findLogin(base.url);
			const token = await secret(`Token (não aparece na tela${found ? "; vazio para entrar pelo navegador" : ""}): `);
			if (token !== "") return { ...service, secret: token };
			if (found === undefined) throw new Error("falta o token");
			if (found.codes !== undefined) {
				const login = await signInByCode(found, (address, code, minutes) =>
					console.log(`Abra ${address} em qualquer aparelho e confirme o código ${code} (vale ${minutes} min). Esperando…`),
				);
				return { ...service, secret: "", login };
			}
			const client = found.registers
				? {}
				: {
						clientId: await ask("ID do cliente OAuth, criado no site do serviço: "),
						clientSecret: await secret("Chave secreta do cliente (não aparece na tela): "),
					};
			// The least the server offers: what only reads, when it says so.
			const reading = found.scopes.filter((s) => s.endsWith("readonly")).join(" ");
			const scope = reading && ((await ask(`Permissões (vazio para só leitura: ${reading}): `)) || reading);
			const login = await signInByBrowser(found, { ...client, ...(scope && { scope }) }, async (address) => {
				console.log(`Abra este endereço no navegador e autorize:\n\n${address}\n`);
				return await ask("No fim, o navegador mostra um erro de conexão. Cole aqui o endereço da barra dele: ");
			});
			return { ...service, secret: "", login };
		});
		await services.save(next);
		try {
			const offered = await serverTools(services, next);
			// A new server starts with the tools it says only read.
			next.tools = offered.filter((t) => (saved === undefined ? t.readOnly : saved.tools.some((s) => s.name === t.name)));
		} catch (error) {
			// Refused: what was there before comes back.
			await (saved === undefined ? services.remove(name) : services.save(saved));
			throw error;
		}
		await services.update(name, { tools: next.tools });
		console.log(`Guardado; o bot já pode usar. Liberado: ${released(next)}. Para ver e mudar: bot service tools ${name}`);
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
	const offered = await serverTools(services, saved);
	const unknown = rest.filter((r) => !offered.some((t) => t.name === r));
	if (action === "allow" && unknown.length > 0) throw new Error(`${name} não oferece: ${unknown.join(" ")}`);
	const names = action === "allow" ? rest : saved.tools.map((t) => t.name);
	// Saved also when only listing: the server may have changed what it says of a tool.
	await services.update(name, { tools: offered.filter((t) => names.includes(t.name)) });
	for (const t of offered)
		console.log(`${names.includes(t.name) ? "✓" : " "} ${t.name}  ${t.readOnly ? "[só leitura] " : ""}${t.description?.split("\n")[0]}`);
}

function showQr(link: string) {
	const qr = spawnSync("qrencode", ["-t", "ANSIUTF8", "-m", "2", link], { encoding: "utf8" });
	console.log(qr.status === 0 ? qr.stdout : "(sem o qrencode, não há QR Code: apt install qrencode)");
}

const when = (ts: number | null) => (ts === null ? "-" : formatTime(ts));

switch (command) {
	case "login": {
		const models = subscriptionModels(config.credentialsPath);
		const controller = new AbortController();
		process.on("SIGINT", () => controller.abort(new Error("login cancelado")));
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
			showQr(link);
			console.log(`Link, para colar no app: ${link}`);
		}
		console.log(`Código: ${code}. Vale 10 minutos, uma vez.`);
		break;
	}
	case "app": {
		if (config.publicUrl === undefined) throw new Error("falta BOT_PUBLIC_URL, o endereço de onde baixar");
		if (!existsSync(config.appPath)) throw new Error("falta o app; na VM, rode deploy/app.sh");
		const link = downloadLink(config.publicUrl, loadKey(config.keyPath, true));
		showQr(link);
		console.log(`Aponte a câmera do celular, ou abra nele: ${link}`);
		console.log("Vale 1 hora. O Android pede para permitir a instalação pelo navegador. Depois, pareie com bot pair.");
		break;
	}
	case "backup": {
		if (args[0] === "key") {
			const secret = await createBackupKey(config);
			console.log(`Chave do backup, mostrada só agora. Guarde no seu gerenciador de senhas:\n\n${secret}\n`);
			console.log("Sem ela, ninguém abre os backups, nem esta VM.");
			break;
		}
		if (!(await hasBackupKey(config))) throw new Error("falta a chave: rode bot backup key");
		const db = await openDb(config.dbPath);
		const obs = new Obs(db, console.error);
		try {
			const done = await backup(db, config);
			await obs.event("backup", done);
			console.log(`Guardado: ${done}.`);
		} catch (error) {
			await obs.event("error", `backup: ${error instanceof Error ? error.message : error}`);
			throw error;
		} finally {
			obs.close();
			await db.close();
		}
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
