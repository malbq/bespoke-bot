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
import { PLUGGY_CREDENTIAL, pluggyKey } from "./pluggy.ts";
import { stats } from "./stats.ts";
import { formatTime } from "./time.ts";

const USAGE = `uso: bot <comando>
  login              entra na assinatura do ChatGPT (código de aparelho, sem navegador na VM)
  logout             apaga o login do ChatGPT
  pluggy             guarda o client ID e o secret da Pluggy, depois de conferi-los; o bot ganha a ferramenta
                     dos dados bancários quando o serviço reinicia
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
	case "pluggy": {
		const input = createInterface({ input: process.stdin, output: process.stdout });
		const clientId = (await input.question("Client ID: ")).trim();
		// The secret is not shown while it is typed or pasted.
		const tty = process.stdin.isTTY;
		if (tty) spawnSync("stty", ["-echo"], { stdio: "inherit" });
		const clientSecret = (
			await input.question("Client secret: ").finally(() => tty && spawnSync("stty", ["echo"], { stdio: "inherit" }))
		).trim();
		input.close();
		console.log("");
		await pluggyKey({ clientId, clientSecret });
		await new FileCredentialStore(config.credentialsPath).modify(PLUGGY_CREDENTIAL, async () => ({
			type: "api_key",
			key: clientSecret,
			env: { clientId },
		}));
		console.log("A Pluggy aceitou e as credenciais estão guardadas. O bot ganha a ferramenta quando o serviço reiniciar.");
		break;
	}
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
