// The real gateway, for the app's end-to-end tests: a core on the faux provider, in a temporary folder, on a free
// port. Never the production database, key or port. Needs `npm ci` in server/.
//
// Prints one JSON line when ready: { port, key, pid } (the VM's public key, hex). Then reads commands, one JSON per line,
// and answers each with one JSON line:
//   { "cmd": "pair" }                       → { "code": "1234-5678", "link": "bot://pair?…" }   for someone new
//   { "cmd": "pair", "person": 1 }          → the same, for another device of person 1
//   { "cmd": "reply", "texts": ["Oi."] }    → { "ok": true }   the bot's next answers
//   { "cmd": "plan", "limits": {…} }        → { "ok": true }   the subscription's usage (PlanLimits), sent as `plan`
// With the path of a Firebase service account's key as its argument, the pushes really go out, to a phone.
// The link points at ws://127.0.0.1:<port>; on a phone, `adb reverse tcp:<port> tcp:<port>` brings it there.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { ChatLog } from "../../server/src/chatlog.ts";
import { Core } from "../../server/src/core.ts";
import { openDb } from "../../server/src/db.ts";
import { Gateway } from "../../server/src/gateway.ts";
import { generateKeyPair } from "../../server/src/noise.ts";
import { pairingLink } from "../../server/src/pairing.ts";
import { loadPush } from "../../server/src/push.ts";

const dir = await mkdtemp(join(tmpdir(), "bot-app-test-"));
const db = await openDb(join(dir, "bot.sqlite"));
const chatlog = new ChatLog(db);
const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 500_000 }] });
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();
const core = await Core.open({
	db,
	chatlog,
	models,
	model: { provider: model.provider, modelId: model.id },
	chatFiles: join(dir, "files"),
});
const key = generateKeyPair();
const push = loadPush(process.argv[2] ?? "", { key, chatlog, obs: core.obs, report: console.error });
const gateway = await Gateway.start({
	core,
	chatlog,
	key,
	port: 0,
	push: (message, devices) => void push?.send(message, devices),
	limits: { ackMs: 200 },
});

const out = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);
out({ port: gateway.port, key: key.publicKey.toString("hex"), pid: process.pid });

async function stop() {
	await gateway.close();
	await core.close();
	await rm(dir, { recursive: true, force: true });
	process.exit(0);
}
process.on("SIGTERM", stop);

// stdin closing means the test is over.
const input = createInterface({ input: process.stdin });
input.on("close", stop);
for await (const line of input) {
	const command = JSON.parse(line);
	if (command.cmd === "pair") {
		const code = await chatlog.createPairingCode(command.person);
		out({ code, link: pairingLink(`ws://127.0.0.1:${gateway.port}`, key.publicKey, code) });
	} else if (command.cmd === "reply") {
		faux.setResponses(command.texts.map((text: string) => fauxAssistantMessage(text)));
		out({ ok: true });
	} else if (command.cmd === "plan") {
		await core.obs.limits(command.limits);
		out({ ok: true });
	} else out({ error: `unknown command ${command.cmd}` });
}
