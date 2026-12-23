// The service: core and gateway in one process. systemd restarts it on any exit.
import { ChatLog } from "./chatlog.ts";
import { loadConfig } from "./config.ts";
import { Core } from "./core.ts";
import { FileCredentialStore } from "./credentials.ts";
import { openDb } from "./db.ts";
import { Gateway } from "./gateway.ts";
import { loadKey } from "./keys.ts";
import { PROVIDER, subscriptionModels } from "./models.ts";
import { loadPush } from "./push.ts";
import { Services } from "./services.ts";

const config = loadConfig();
const log = (message: string, error?: unknown) => console.error(message, error ?? "");

const key = loadKey(config.keyPath, true);
let core: Core | undefined;
const models = subscriptionModels(config.credentialsPath, (limits) => void core?.obs.limits(limits));
for (const ref of [config.model, config.compactorModel]) {
	if (models.getModel(ref.provider, ref.modelId) === undefined) throw new Error(`unknown model ${ref.provider}/${ref.modelId}`);
}
if ((await models.getAuth(PROVIDER).catch(() => undefined)) === undefined) {
	log(`no ChatGPT login yet: runs fail until someone runs "bot login"`);
}

const db = await openDb(config.dbPath);
const chatlog = new ChatLog(db);
core = await Core.open({
	db,
	chatlog,
	models,
	model: config.model,
	compactorModel: config.compactorModel,
	thinkingLevel: config.thinkingLevel,
	files: config.files,
	filesUser: config.filesUser,
	chatFiles: config.chatFilesPath,
	services: new Services(new FileCredentialStore(config.credentialsPath)),
	report: log,
});
const report = (message: string, error?: unknown) => {
	log(message, error);
	void core?.obs.event("error", `${message} ${error instanceof Error ? error.message : (error ?? "")}`.trim());
};
const push = loadPush(config.fcmPath, { key, chatlog, obs: core.obs, report });
if (push === undefined) log(`no ${config.fcmPath}: no notifications`);
const gateway = await Gateway.start({
	core,
	chatlog,
	key,
	host: config.listen.host,
	port: config.listen.port,
	app: config.appPath,
	...(push ? { push: (message, devices) => void push.send(message, devices) } : {}),
	report,
});
await core.recover();
log(`bot up on ${config.listen.host}:${gateway.port}, model ${config.model.provider}/${config.model.modelId}`);

let stopping = false;
async function stop(code: number) {
	if (stopping) return;
	stopping = true;
	const force = setTimeout(() => process.exit(code), 10_000);
	force.unref();
	await gateway.close().catch((error) => log("gateway close", error));
	await core?.close().catch((error) => log("core close", error));
	process.exit(code);
}
process.on("SIGTERM", () => void stop(0));
process.on("SIGINT", () => void stop(0));
// A storage failure closes the Harness; exit so systemd starts a fresh process on the consistent file.
void core.harness.closed.then((end) => {
	if (end.kind === "failed") {
		log("harness failed", end.error);
		void stop(1);
	}
});
