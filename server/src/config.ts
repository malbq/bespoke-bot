// Settings from the environment (/etc/bot/bot.env under systemd). No secrets here: the ChatGPT token lives in the
// credentials file, written by `bot login`.
import { join } from "node:path";
import type { ModelRef } from "@earendil-works/pi-durable";

type Config = {
	dbPath: string;
	credentialsPath: string;
	keyPath: string;
	/** The key of the Firebase service account, which sends the pushes; without the file there are none. */
	fcmPath: string;
	/** The app's installer, put there by `deploy/app.sh`. */
	appPath: string;
	/** The chat's copy of every file sent in it. */
	chatFilesPath: string;
	listen: { host: string; port: number };
	model: ModelRef;
	compactorModel: ModelRef;
	thinkingLevel: "minimal" | "low" | "medium" | "high" | "xhigh";
	/** The folder the bot reads files from (the Dropbox); without it, the bot has no file tools. */
	files?: string;
	/** The Linux user the file tools run as, through sudo; it can read the files, not the bot's data. */
	filesUser?: string;
	/** The address apps connect to, from outside (wss://…); it goes in the pairing QR Code. */
	publicUrl?: string;
};

function modelRef(value: string, fallback: string): ModelRef {
	const text = value || fallback;
	const slash = text.indexOf("/");
	if (slash <= 0) throw new Error(`model must be provider/modelId: ${text}`);
	return { provider: text.slice(0, slash), modelId: text.slice(slash + 1) };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const [host = "127.0.0.1", port = "8787"] = (env.BOT_LISTEN || "127.0.0.1:8787").split(":");
	const data = env.BOT_DATA || "/var/lib/bot";
	const thinking = env.BOT_THINKING || "medium";
	if (!["minimal", "low", "medium", "high", "xhigh"].includes(thinking)) throw new Error(`BOT_THINKING: ${thinking}`);
	return {
		dbPath: join(data, "bot.sqlite"),
		credentialsPath: join(data, "credentials.json"),
		keyPath: join(data, "noise.key"),
		fcmPath: join(data, "fcm.json"),
		appPath: join(data, "app.apk"),
		chatFilesPath: join(data, "chat-files"),
		listen: { host, port: Number(port) },
		model: modelRef(env.BOT_MODEL ?? "", "openai-codex/gpt-6.3-astra"),
		compactorModel: modelRef(env.BOT_COMPACTOR_MODEL ?? "", "openai-codex/gpt-6.2-sol"),
		thinkingLevel: thinking as Config["thinkingLevel"],
		files: env.BOT_FILES || undefined,
		filesUser: env.BOT_FILES_USER || undefined,
		publicUrl: env.BOT_PUBLIC_URL || undefined,
	};
}
