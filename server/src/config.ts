// Settings from the environment (/etc/bot/bot.env under systemd). No secrets here: the ChatGPT token lives in the
// credentials file, written by `bot login`.
import type { ModelRef } from "@earendil-works/pi-durable";

export type Config = {
	botName: string;
	timeZone: string;
	dbPath: string;
	credentialsPath: string;
	keyPath: string;
	listen: { host: string; port: number };
	model: ModelRef;
	compactorModel: ModelRef;
	thinkingLevel: "minimal" | "low" | "medium" | "high" | "xhigh";
};

function modelRef(value: string, fallback: string): ModelRef {
	const text = value || fallback;
	const slash = text.indexOf("/");
	if (slash <= 0) throw new Error(`model must be provider/modelId: ${text}`);
	return { provider: text.slice(0, slash), modelId: text.slice(slash + 1) };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const [host, port] = (env.BOT_LISTEN || "127.0.0.1:8787").split(":");
	const thinking = env.BOT_THINKING || "medium";
	if (!["minimal", "low", "medium", "high", "xhigh"].includes(thinking)) throw new Error(`BOT_THINKING: ${thinking}`);
	return {
		botName: env.BOT_NAME || "Bot",
		timeZone: env.BOT_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
		dbPath: env.BOT_DB || "/var/lib/bot/bot.sqlite",
		credentialsPath: env.BOT_CREDENTIALS || "/var/lib/bot/credentials.json",
		keyPath: env.BOT_KEY || "/var/lib/bot/noise.key",
		listen: { host, port: Number(port) },
		model: modelRef(env.BOT_MODEL ?? "", "openai-codex/gpt-6.2-sol"),
		compactorModel: modelRef(env.BOT_COMPACTOR_MODEL ?? "", "openai-codex/gpt-6-luna"),
		thinkingLevel: thinking as Config["thinkingLevel"],
	};
}
