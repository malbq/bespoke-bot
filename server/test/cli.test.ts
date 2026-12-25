// The `bot` command, as another process over a folder of its own. With the service running, it is in `e2e.test.ts`.
import assert from "node:assert/strict";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ChatLog } from "../src/chatlog.ts";
import { FileCredentialStore } from "../src/credentials.ts";
import { openDb } from "../src/db.ts";
import { loadKey } from "../src/keys.ts";
import { generateKeyPair } from "../src/noise.ts";
import { Services } from "../src/services.ts";
import { installation } from "./installation.ts";
import { atEnd } from "./rig.ts";
import { loginServer, mcpServer, SECRET, tool } from "./servers.ts";

const vaultOf = (data: string) => new Services(new FileCredentialStore(join(data, "credentials.json")));

// Each one waits for other processes most of the time: they can wait together.
describe("the bot command", { concurrency: true }, () => {
	it("pairs people, shows and revokes their devices, and says what it does not know", async (t) => {
		const { data, bot } = await installation(t);
		const db = await openDb(join(data, "bot.sqlite"));
		atEnd(t, () => db.close());
		const chatlog = new ChatLog(db);

		const [usage, help, unknown, nobody] = await Promise.all([bot(), bot("help"), bot("voar"), bot("devices")]);
		assert.match(help, /^uso: bot <comando>\n/);
		assert.equal(usage, help);
		assert.equal(unknown, `2: ${help}`);
		assert.equal(nobody, "Ninguém pareado.\n");

		const paired = await bot("pair");
		assert.match(paired, /^Para alguém novo.*\n.*[█▀▄]{20}/, "the QR Code");
		const link = new URL(/bot:\/\/pair\S+/.exec(paired)![0]);
		assert.equal(link.searchParams.get("key"), loadKey(join(data, "noise.key"), false).publicKey.toString("base64url"));
		const device = await chatlog.pairDevice(link.searchParams.get("code")!, generateKeyPair().publicKey, "Ana Paula");
		assert.ok(typeof device === "object");
		// Her second device: by name, with or without the case, or by id.
		for (const who of [["ana", "paula"], ["1"]]) {
			const [, code] = /^Para outro aparelho de Ana Paula:\n.*Código: (\S+)\./s.exec(await bot("pair", ...who))!;
			const again = await chatlog.pairDevice(code!, generateKeyPair().publicKey, undefined);
			assert.equal(typeof again === "object" && again.person, 1);
		}
		assert.equal(await bot("revoke", device.id), "Revogado. A conexão aberta cai em até 30 s.\n");
		await chatlog.pairDevice(await chatlog.createPairingCode(), generateKeyPair().publicKey, "Bia");
		const [stranger, listed, again, none, bad, zero, stats] = await Promise.all([
			bot("pair", "Caio"),
			bot("devices"),
			bot("revoke", device.id),
			bot("revoke"),
			bot("stats", "ontem"),
			bot("stats", "0"),
			bot("stats"),
		]);
		assert.equal(stranger, "1: bot: ninguém se chama Caio; veja bot devices\n", "what went wrong, and no code around it");
		const at = "\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\dZ";
		const active = `    aparelho \\S+  pareado ${at}  visto -  ativo\n`;
		assert.match(
			listed,
			new RegExp(`^1  Ana Paula\n    aparelho ${device.id}  pareado ${at}  visto -  revogado ${at}\n${active}${active}2  Bia\n${active}$`),
		);
		assert.equal(again, "Nenhum aparelho ativo com esse id.\n");
		assert.match(none, /^1: bot: uso: bot revoke/);
		for (const wrong of [bad, zero]) assert.match(wrong, /^1: bot: uso: bot stats/);
		assert.match(stats, /^Últimos 7 dias.*nenhuma/s);
	});

	it("shows what it can without the address, the app or the program that draws the QR Code", async (t) => {
		const { data, env, bot } = await installation(t);
		assert.match(await bot("app"), /^1: bot: falta o app/);
		await writeFile(join(data, "app.apk"), "o instalador");
		// Node is called by its path, and nothing else is found.
		env.PATH = data;
		const [app, pair] = await Promise.all([bot("app"), bot("pair")]);
		assert.match(app, /^\(sem o qrencode.*\nAponte a câmera do celular, ou abra nele: https:\/\/bot\.example\.com\/app\/\S+\n/);
		assert.match(pair, /^Para alguém novo.*\n\(sem o qrencode.*\nLink, para colar no app: bot:\/\/pair\S+\nCódigo: /);
		delete env.BOT_PUBLIC_URL;
		assert.match(await bot("app"), /^1: bot: falta BOT_PUBLIC_URL/);
		assert.match(await bot("pair"), /^Para alguém novo.*\n\(sem BOT_PUBLIC_URL.*\nCódigo: \d{4}-\d{4}\. Vale 10 minutos/);
	});

	it("signs in to ChatGPT only when the person confirms the code", async (t) => {
		const { data, internet, start, login } = await installation(t);
		const store = new FileCredentialStore(join(data, "credentials.json"));
		const givenUp = start.bot("login");
		await givenUp.says(/o código: ABCD-1234\n\(vale por 15 minutos\)/);
		assert.equal(await givenUp.stop("SIGINT"), 1);
		assert.match(givenUp.screen, /minutos\)\nbot: login cancelado\n$/);
		assert.equal(await store.read("openai-codex"), undefined);

		internet.refuses = true;
		assert.match(await login(), /^1: Abra .*access_denied/s);
		assert.equal(await store.read("openai-codex"), undefined);

		internet.refuses = false;
		assert.match(await login(), /\nLogin feito\..*\n$/);
		assert.equal((await store.read("openai-codex"))?.type, "oauth");
		assert.equal((await stat(store.path)).mode & 0o777, 0o600);
	});

	it("backs up only with a key, shown once, and keeps a failure for bot stats", async (t) => {
		const { files, env, bot } = await installation(t);
		assert.match(await bot("backup"), /^1: bot: falta a chave: rode bot backup key/);
		assert.match(await bot("backup", "key"), /\n\nAGE-SECRET-KEY-\S+\n\n/);
		const again = await bot("backup", "key");
		assert.match(again, /^1: bot: já existe uma chave/);
		assert.doesNotMatch(again, /AGE-SECRET-KEY/);
		delete env.BOT_FILES;
		assert.match(await bot("backup"), /^1: bot: sem BOT_FILES/);
		env.BOT_FILES = files;
		assert.match(await bot("backup"), /^Guardado: /);
		assert.match(await bot("stats", "1"), /Erros: 1\n.*backup: sem BOT_FILES.*\n\nBackups: 1\n/);
	});
});

describe("bot service", { concurrency: true }, () => {
	it("never shows a secret on the terminal, and changes only what was asked", async (t) => {
		const { data, terminal } = await installation(t);
		const offers = [tool("ver_horas"), tool("apagar_horas", false)];
		const { url } = await mcpServer(t, offers, "");
		const services = vaultOf(data);
		const first = await terminal("service add horas", [url, "horas trabalhadas", SECRET]);
		assert.match(first, /Guardado; .*Liberado: ver_horas\./);
		assert.ok(!first.includes(SECRET), first);
		const saved = { name: "horas", url, secret: SECRET, about: "horas trabalhadas", tools: offers.slice(0, 1) };
		assert.deepEqual(await services.get("horas"), saved);

		const refused = await terminal("service add horas", ["outro-segredo"]);
		assert.match(refused, /^horas já existe: só a entrada muda\./);
		assert.ok(!refused.includes("outro-segredo") && !refused.includes("Guardado"), refused);
		assert.deepEqual(await services.get("horas"), saved);

		assert.match(await terminal("service allow horas apagar_tudo"), /horas não oferece: apagar_tudo/);
		await terminal("service allow horas apagar_horas");
		assert.match(await terminal("service about horas 'horas de cada pessoa'"), /^Trocada/);
		// What someone released stays so: a new token releases nothing else.
		assert.match(await terminal("service add horas", [SECRET]), /Liberado: apagar_horas\./);
		assert.deepEqual(await services.get("horas"), { ...saved, about: "horas de cada pessoa", tools: offers.slice(1) });
		const [list, tools] = await Promise.all([terminal("service list"), terminal("service tools horas")]);
		assert.equal(list, `horas  ${url}\r\n    horas de cada pessoa\r\n    liberado: apagar_horas\r\n`);
		assert.equal(tools, "  ver_horas  [só leitura] faz ver_horas\r\n✓ apagar_horas  faz apagar_horas\r\n");
		await terminal("service remove horas");
		assert.deepEqual(await services.all(), []);
	});

	it("signs in with a code, confirmed on any device", async (t) => {
		const { data, terminal } = await installation(t);
		const bank = await loginServer(t);
		const screen = await terminal("service add banco", [`${bank.url}/mcp`, "", ""]);
		assert.match(screen, new RegExp(`Abra ${bank.url}/abrir em qualquer aparelho e confirme o código ABCD \\(vale 10 min\\)`));
		assert.match(screen, /Guardado; .*Liberado: nada\./);
		assert.doesNotMatch(screen, /acesso\d|renova\d/);
		assert.equal((await vaultOf(data).get("banco"))?.login?.tokens?.access_token, "acesso2");

		// Again, and refused: the login it had stays.
		bank.pending = ["access_denied"];
		assert.match(await terminal("service add banco", [""]), /o login não foi aceito: access_denied/);
		assert.equal((await vaultOf(data).get("banco"))?.login?.tokens?.access_token, "acesso2");
	});

	it("signs in on the browser, with a client made by hand, asking only to read", async (t) => {
		const { data, terminal } = await installation(t);
		const bank = await loginServer(t, { registers: false });
		/** What the person does: opens the address, says yes, and copies the one where the browser stops. */
		const authorize = (screen: string) => {
			const asked = new URL(/http:\S+\/authorize\S+/.exec(screen)![0]).searchParams;
			assert.equal(asked.get("client_id"), "feito");
			assert.equal(asked.get("scope"), "contas.readonly");
			return `${asked.get("redirect_uri")}?code=c1&state=${asked.get("state")}`;
		};
		const screen = await terminal("service add banco", [`${bank.url}/mcp`, "contas", "", "feito", "chave-do-cliente", "", authorize]);
		assert.match(
			screen,
			/; vazio para entrar pelo navegador\).*ID do cliente OAuth[^\n]*: feito\r\n/s,
			"only a secret stays off the screen",
		);
		assert.match(screen, /Permissões \(vazio para só leitura: contas\.readonly\)/);
		assert.match(screen, /Guardado; /);
		assert.doesNotMatch(screen, /chave-do-cliente|acesso\d|renova\d/);
		assert.deepEqual(bank.seen, ["authorization_code c1 feito chave-do-cliente", "refresh_token renova1 feito chave-do-cliente"]);
		assert.equal((await vaultOf(data).get("banco"))?.login?.tokens?.access_token, "acesso2");

		// The address of another login is not taken, and nothing is saved.
		const other = () => "http://127.0.0.1:47111/callback?code=c1&state=outro";
		assert.doesNotMatch(await terminal("service add outro", [`${bank.url}/mcp`, "", "", "feito", "x", "", other]), /Guardado/);
		assert.equal(await vaultOf(data).get("outro"), undefined);
	});

	it("signs in on the browser with no client made by hand where the server takes any, asking for what the person wants", async (t) => {
		const { data, terminal } = await installation(t);
		const bank = await loginServer(t, { codes: false });
		const authorize = (screen: string) => {
			const asked = new URL(/http:\S+\/authorize\S+/.exec(screen)![0]).searchParams;
			assert.equal(asked.get("client_id"), "cliente");
			assert.equal(asked.get("scope"), "contas");
			return `${asked.get("redirect_uri")}?code=c1&state=${asked.get("state")}`;
		};
		assert.match(await terminal("service add banco", [`${bank.url}/mcp`, "", "", "contas", authorize]), /Guardado; /);
		assert.deepEqual(bank.seen, ["authorization_code c1 cliente", "refresh_token renova1 cliente"]);
		assert.equal((await vaultOf(data).get("banco"))?.login?.tokens?.access_token, "acesso2");
	});

	it("saves nothing when something is missing or wrong, and says what", async (t) => {
		const { data, bot, terminal } = await installation(t);
		const { url } = await mcpServer(t, [], "");
		const said = await Promise.all([
			bot("service"),
			bot("service", "voar", "horas"),
			bot("service", "add", "Horas!"),
			bot("service", "tools", "horas"),
			terminal("service add aberto", ["http://bot.example.com/mcp"]),
			terminal("service add horas", [url, "", ""]),
			terminal("service add horas", [url, "", "errado"]),
			bot("service", "list"),
		]);
		for (const [i, what] of [
			/^1: bot: uso: bot service/,
			/^1: bot: uso: bot service/,
			/^1: bot: uso: bot service/,
			/^1: bot: não há serviço horas/,
			/bot: o endereço precisa começar com https/,
			/bot: falta o token/,
			/bot: .*requires authentication/,
			/^Nenhum serviço ligado\.\n$/,
		].entries())
			assert.match(said[i]!, what);
		await vaultOf(data).save({ name: "horas", url, secret: SECRET, about: "", tools: [] });
		assert.match(await bot("service", "about", "horas", " "), /^1: bot: falta o texto/);
	});
});
