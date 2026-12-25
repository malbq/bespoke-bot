// The bot as people have it: the service, the `bot` command and the chat, each a program of its own. What matters most is
// here; the other files go into the details of each part.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ChatLog } from "../src/chatlog.ts";
import { openDb } from "../src/db.ts";
import { loadKey } from "../src/keys.ts";
import { generateKeyPair, unseal } from "../src/noise.ts";
import { installation } from "./installation.ts";
import { atEnd, tempDir, until } from "./rig.ts";
import { mcpServer, SECRET, tool } from "./servers.ts";

const count = (text: string, what: string) => text.split(what).length - 1;

// They wait for other programs most of the time: they can wait together.
describe("an installation", { concurrency: true }, () => {
	it("says that nobody signed in, and answers as soon as someone does, with no restart", async (t) => {
		const { internet, serve, bot, start, join: enter } = await installation(t);
		const service = await serve();
		assert.match(service.screen, /no ChatGPT login yet/);
		const ana = await enter("Ana");
		ana.type("oi");
		await ana.says(/Bot: Não consegui responder: o login do ChatGPT precisa ser refeito \(bot login\)\./);

		// The first token is already old: the service renews it on its own.
		internet.lasts = 0;
		internet.model = () => {
			internet.lasts = 3600;
			return "Oi, Ana!";
		};
		const login = start.bot("login");
		await login.says(/Abra https:\/\/auth\.openai\.com\/codex\/device .* o código: ABCD-1234/);
		internet.confirm();
		await login.says(/Login feito\./);
		assert.equal(await login.ended, 0);
		internet.lasts = 3600;
		ana.type("e agora?");
		await ana.says(/Bot: Oi, Ana!/);
		assert.deepEqual(internet.grants, ["authorization_code", "refresh_token"]);
		assert.match(internet.requests[0]!, /\[Ana · [^\]]+\] oi.*\[Ana · [^\]]+\] e agora\?/, "it knows what was said before the login");

		const stats = await bot("stats");
		assert.match(stats, /1 de 2; espera/);
		assert.match(stats, /gpt-6\.3-astra \(medium\) · respostas +2 +1 +1\.000 +90% +10 /);
		assert.match(stats, /Uso da assinatura \(plus\).*\n.*5 h: 42% .*\n.*7 dias: 7% /);
		assert.match(stats, /Erros: 1\n/);

		assert.equal(await bot("logout"), "Login apagado.\n");
		ana.type("e sem login?");
		await until(async () => /Erros: 2\n/.test(await bot("stats")), "the failure in bot stats");
		assert.equal(internet.requests.length, 1);
		assert.equal(await service.stop(), 0);
	});

	it("loses nothing and repeats nothing when the service dies in the middle of an answer", async (t) => {
		const { internet, serve, login, join: enter } = await installation(t);
		await login();
		const first = await serve();
		const [ana, bia] = await Promise.all([enter("Ana"), enter("Bia")]);
		internet.model = () => new Promise(() => {});
		ana.type("quanto é 2+2?");
		await bia.says(/Ana: quanto é 2\+2\?/);
		await until(() => internet.requests.length === 1, "the model to be asked");
		assert.doesNotMatch(first.screen, /no ChatGPT login/);
		await first.stop("SIGKILL");
		await Promise.all([ana.says(/conexão fechada/), bia.says(/conexão fechada/)]);

		internet.model = () => "São 4.";
		const second = await serve();
		const back = await enter("Ana", "again");
		await back.says(/Bot: São 4\./);
		assert.equal(count(back.screen, "quanto é 2+2?"), 1);

		// Stopped with nothing to do, it starts again in silence.
		assert.equal(await second.stop(), 0);
		await serve();
		const again = await enter("Bia", "again");
		internet.model = () => "De nada.";
		again.type("obrigada");
		await again.says(/Bot: De nada\./);
		assert.equal(count(again.screen, "Bot: São 4."), 1);
		assert.equal(internet.requests.length, 3);
	});

	it("reminds on time, also when the service was down at that time", async (t) => {
		const { internet, serve, login, join: enter } = await installation(t);
		await login();
		const service = await serve();
		const ana = await enter("Ana");
		let at = 0;
		internet.model = (request) => {
			if (request.includes("function_call_output")) return "Marcado.";
			at = Date.now() + 1_000;
			return { tool: "reminder_create", args: { at: new Date(at).toISOString(), text: "Ana: remédio" } };
		};
		ana.type("me lembra do remédio?");
		await ana.says(/Bot: Marcado\./);
		assert.equal(await service.stop("SIGINT"), 0);
		await until(() => Date.now() > at, "the time of the reminder");
		await serve();
		await (await enter("Ana", "again")).says(/Bot: ⏰ Ana: remédio/);
	});

	it("uses a service as soon as someone adds it, until someone removes it, and never shows its secret", async (t) => {
		const { internet, serve, login, bot, terminal, join: enter } = await installation(t);
		await login();
		const service = await serve();
		const ana = await enter("Ana");
		const hours = await mcpServer(t, [tool("ver_horas"), tool("apagar_horas", false)], `40 horas, ${SECRET}`);
		assert.match(await terminal("service add horas", [hours.url, "horas trabalhadas", SECRET]), /Liberado: ver_horas\./);

		internet.model = (request) =>
			request.includes("function_call_output") ? "São 40." : { tool: "mcp__horas__ver_horas", args: { mes: 12 } };
		ana.type("quantas horas?");
		await ana.says(/Bot: São 40\./);
		assert.deepEqual(hours.called, ['ver_horas {"mes":12}']);
		assert.match(internet.requests.at(-1)!, /40 horas, \[segredo\]/);
		assert.doesNotMatch(internet.requests[0]!, /apagar_horas/);

		await bot("service", "remove", "horas");
		internet.model = () => "Não sei.";
		ana.type("e agora?");
		await ana.says(/Bot: Não sei\./);
		assert.ok(![...internet.requests, service.screen, ana.screen].join().includes(SECRET));
	});

	it("notifies the phone of who is not there, and only that phone can read it", async (t) => {
		const { data, internet, serve, login, bot, join: enter } = await installation(t);
		const private_key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
		const account = { project_id: "projeto", client_email: "bot@projeto", private_key, token_uri: "https://oauth2.googleapis.com/token" };
		await writeFile(join(data, "fcm.json"), JSON.stringify(account));
		await login();
		await serve();
		const ana = await enter("Ana");
		// Bia's phone, that was here before.
		const phone = generateKeyPair();
		const db = await openDb(join(data, "bot.sqlite"));
		atEnd(t, () => db.close());
		const chatlog = new ChatLog(db);
		const bia = await chatlog.pairDevice(await chatlog.createPairingCode(), phone.publicKey, "Bia");
		assert.ok(typeof bia === "object");
		await chatlog.setFcmToken(bia.id, "celular-da-bia");

		internet.model = () => "Combinado.";
		ana.type("jantar às 8?");
		await ana.says(/Bot: Combinado\./);
		await until(() => internet.pushes.length === 2, "the notifications");
		const service = loadKey(join(data, "noise.key"), false).publicKey;
		const read = internet.pushes.map(({ fid, data }) => {
			const { author, text } = JSON.parse(String(unseal(service, phone, Buffer.from(data.m, "base64"))));
			return `${fid}: ${author}: ${text}`;
		});
		assert.deepEqual(read.sort(), ["celular-da-bia: Ana: jantar às 8?", "celular-da-bia: Bot: Combinado."]);
		await until(async () => /2 entregues ao Google/.test(await bot("stats")), "the notifications in bot stats");
	});

	it("closes on a revoked device, and on no other", async (t) => {
		const { internet, serve, login, bot, join: enter } = await installation(t);
		await login();
		await serve();
		const ana = await enter("Ana");
		const bia = await enter("Bia");
		const id = /Bia\n +aparelho (\S+)/.exec(await bot("devices"))![1]!;
		assert.match(await bot("revoke", id), /^Revogado\./);
		bia.type("ainda estou aqui?");
		await bia.says(/conexão fechada/);
		await assert.rejects(enter("Bia", "again"), /recusado: unknown_device/);
		await assert.rejects(enter("Bia", "0000-0000"), /recusado: bad_code/);
		assert.match(await bot("stats"), /Erros: 1\n.*gateway: failed pairing from 127\.0\.0\.1/);
		internet.model = () => "Só nós dois.";
		ana.type("quem está aí?");
		await ana.says(/Bot: Só nós dois\./);
		assert.doesNotMatch(internet.requests.join(), /ainda estou aqui/);
	});

	it("gives the app to who has the link", async (t) => {
		const { data, serve, bot } = await installation(t);
		await serve();
		await writeFile(join(data, "app.apk"), "o instalador");
		const link = /(http:\S+)/.exec(await bot("app"))![1]!;
		assert.equal(await (await fetch(link)).text(), "o instalador");
	});

	it("comes back from its backup on another machine, with the same people, devices and messages", async (t) => {
		const old = await installation(t);
		await old.login();
		await old.serve();
		old.internet.model = () => "Guardei.";
		const ana = await old.join("Ana");
		ana.type("a chave está no vaso");
		await ana.says(/Bot: Guardei\./);
		const secret = /AGE-SECRET-KEY-\S+/.exec(await old.bot("backup", "key"))![0];
		assert.match(await old.bot("backup"), /^Guardado: \d+ KiB, 0 anexos\.\n$/);
		assert.match(await old.bot("stats"), /Backups: 1\n.* KiB, 0 anexos/);

		// As the vm-ops skill says to do it.
		const data = await tempDir(t);
		const key = join(data, "chave.txt");
		await writeFile(key, secret);
		execFileSync("tar", ["-xz", "-C", data], { input: execFileSync("age", ["-d", "-i", key, join(old.files, ".bespoke-bot", "data")]) });
		// What Ana's phone keeps.
		await writeFile(join(data, "chat-ana.key"), await readFile(join(old.data, "chat-ana.key")));
		const restored = await installation(t, data);
		await restored.login();
		await restored.serve();
		restored.internet.model = () => "No vaso.";
		const back = await restored.join("Ana", "again");
		await back.says(/Ana: a chave está no vaso\n.*Bot: Guardei\./);
		back.type("onde está a chave?");
		await back.says(/Bot: No vaso\./);
		assert.match(restored.internet.requests[0]!, /a chave está no vaso/);
	});

	it("does not start with a setting it cannot use, nor twice", async (t) => {
		const { env, serve, start } = await installation(t);
		await serve();
		for (const [name, value, why] of [
			["BOT_MODEL", "openai-codex/nenhum", /unknown model openai-codex\/nenhum/],
			["BOT_MODEL", "nenhum", /model must be provider\/modelId: nenhum/],
			["BOT_THINKING", "muito", /BOT_THINKING: muito/],
			["BOT_LISTEN", env.BOT_URL?.replace("ws://", ""), /EADDRINUSE/],
		] as const) {
			const failed = start.service({ [name]: value });
			assert.equal(await failed.ended, 1, name);
			assert.match(failed.screen, why);
		}
	});

	it("ends when it cannot write, for systemd to start it again, and then answers what was left", async (t) => {
		const { data, internet, serve, login, join: enter } = await installation(t);
		await login();
		const service = await serve();
		const ana = await enter("Ana");
		const db = await openDb(join(data, "bot.sqlite"));
		atEnd(t, () => db.close());
		// As with a full disk: no write of the conversation is accepted.
		const tables = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pi_%'");
		for (const { name } of tables)
			for (const what of ["INSERT", "UPDATE"])
				await db.run(`CREATE TRIGGER full_${what}_${name} BEFORE ${what} ON ${name} BEGIN SELECT RAISE(ABORT, 'disco cheio'); END`);
		ana.type("oi");
		assert.equal(await service.ended, 1);
		assert.match(service.screen, /harness failed.*disco cheio/s);

		for (const { name } of tables) for (const what of ["INSERT", "UPDATE"]) await db.run(`DROP TRIGGER full_${what}_${name}`);
		internet.model = () => "Oi, Ana!";
		await serve();
		await (await enter("Ana", "again")).says(/Bot: Oi, Ana!/);
	});
});
