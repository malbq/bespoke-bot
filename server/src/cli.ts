#!/usr/bin/env node
// The `bot` command, for the person who runs the VM. It opens the same files as the service, never the Harness.
import { ChatLog } from "./chatlog.ts";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { loadKey } from "./keys.ts";
import { PROVIDER, subscriptionModels } from "./models.ts";
import { stats } from "./stats.ts";

const USAGE = `uso: bot <comando>
  login              entra na assinatura do ChatGPT (código de aparelho, sem navegador na VM)
  logout             apaga o login do ChatGPT
  pair <pessoa>      cria um código de pareamento de 10 minutos para um aparelho da pessoa
  devices            lista os aparelhos pareados
  revoke <id>        revoga um aparelho
  stats [dias]       mostra uso, custo, cache, tempos, compactações e erros (padrão: 7 dias)
  key                mostra a chave pública da VM (vai no app)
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

const when = (ts: number | null) =>
	ts === null ? "-" : new Date(ts).toLocaleString("pt-BR", { timeZone: config.timeZone, dateStyle: "short", timeStyle: "short" });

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
	case "logout":
		await subscriptionModels(config.credentialsPath).logout(PROVIDER);
		console.log("Login apagado.");
		break;
	case "pair": {
		const person = args[0];
		if (!person) throw new Error("uso: bot pair <pessoa>");
		const code = await withChatLog((chatlog) => chatlog.createPairingCode(person.toLowerCase()));
		console.log(`Código para ${person.toLowerCase()}: ${code} (vale 10 minutos, uma vez)`);
		break;
	}
	case "devices":
		await withChatLog(async (chatlog) => {
			const devices = await chatlog.devices();
			if (devices.length === 0) return console.log("Nenhum aparelho pareado.");
			for (const d of devices) {
				const state = d.revoked_at === null ? "ativo" : `revogado ${when(d.revoked_at)}`;
				console.log(`${d.id}  ${d.person.padEnd(12)} ${d.label.padEnd(24)} visto ${when(d.last_seen_at)}  ${state}`);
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
			console.log(await stats(db, days, config.timeZone));
		} finally {
			await db.close();
		}
		break;
	}
	case "key": {
		const key = loadKey(config.keyPath, true);
		console.log(`base64: ${key.publicKey.toString("base64")}`);
		console.log(`hex:    ${key.publicKey.toString("hex")}`);
		break;
	}
	default:
		console.log(USAGE);
		process.exitCode = command === undefined || command === "help" ? 0 : 2;
}
