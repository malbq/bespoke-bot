// Notifications on phones, through Firebase Cloud Messaging: its HTTP v1 API, called with the service account's key.
// Google carries each notice without reading it: it goes sealed for the device's own key.
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { ChatLog, ChatMessage, Device } from "./chatlog.ts";
import { googleToken, type ServiceAccount } from "./google.ts";
import type { Report } from "./memory/compactor.ts";
import { type KeyPair, seal } from "./noise.ts";
import type { Obs, PushOutcome } from "./obs.ts";
import type { PushNotice } from "./protocol.ts";

type PushOptions = {
	key: KeyPair;
	chatlog: ChatLog;
	obs: Obs;
	report: Report;
	/** Another server and other waits, for the tests. */
	api?: string;
	retryMs?: number[];
};

/** More than a notification shows, and small enough for FCM's 4 KB once sealed and in base64, whatever the script. */
const NOTICE_CHARS = 450;
const TIMEOUT_MS = 10_000;

/** Undefined without the key file: an installation without Firebase has no notifications. */
export function loadPush(path: string, options: PushOptions): Push | undefined {
	let json: string;
	try {
		json = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return new Push(JSON.parse(json), options);
}

class Push {
	readonly #account: ServiceAccount;
	readonly #options: PushOptions;
	#access: { token: Promise<string>; until: number } | undefined;

	constructor(account: ServiceAccount, options: PushOptions) {
		this.#account = account;
		this.#options = options;
	}

	/** Never throws: a notification that does not go out is reported, and the message is in the chat all the same. */
	async send(message: ChatMessage, devices: Device[]): Promise<void> {
		const { chatlog, key, obs, report } = this.#options;
		try {
			const text = [...(message.text || message.files.map((f) => f.name).join(", "))].slice(0, NOTICE_CHARS).join("");
			const notice: PushNotice = { seq: message.seq, author: await chatlog.authorName(message.author), text };
			const payload = Buffer.from(JSON.stringify(notice));
			const one = async (device: Device): Promise<PushOutcome> => {
				if (device.fcm_token === null) return "off";
				const sealed = seal(key, Buffer.from(device.public_key), payload).toString("base64");
				const gone = await this.#post(device.fcm_token, sealed);
				if (gone) await chatlog.dropFcmToken(device.id, device.fcm_token);
				return gone ? "off" : "sent";
			};
			await Promise.all(
				devices.map(async (device) => {
					const outcome = await one(device).catch((error): PushOutcome => {
						report("push", error);
						return "failed";
					});
					await obs.event("push", outcome);
				}),
			);
		} catch (error) {
			report("push", error);
		}
	}

	/** True when the app is no longer there. What may pass (network, their server, too many at once) is tried again. */
	async #post(fid: string, m: string): Promise<boolean> {
		const { api = "https://fcm.googleapis.com", retryMs = [2_000, 10_000, 60_000] } = this.#options;
		const body = JSON.stringify({ message: { fid, data: { m }, android: { priority: "HIGH" } } });
		for (let attempt = 0; ; attempt++) {
			let failure: Error;
			let after = 0;
			try {
				const response = await fetch(`${api}/v1/projects/${this.#account.project_id}/messages:send`, {
					method: "POST",
					headers: { authorization: `Bearer ${await this.#token()}`, "content-type": "application/json" },
					body,
					signal: AbortSignal.timeout(TIMEOUT_MS),
				});
				if (response.ok) return false;
				const answer = await response.text();
				if (response.status === 404 && answer.includes("UNREGISTERED")) return true;
				failure = new Error(`FCM ${response.status}: ${answer.replace(/\s+/g, " ").slice(0, 300)}`);
				if (response.status === 401) this.#access = undefined;
				else if (response.status !== 429 && response.status < 500) throw new Refused(failure.message);
				after = Number(response.headers.get("retry-after") ?? 0) * 1000 || 0;
			} catch (error) {
				if (error instanceof Refused) throw error;
				failure = error as Error;
			}
			const wait = retryMs[attempt];
			if (wait === undefined) throw failure;
			await sleep(Math.max(wait, after), undefined, { ref: false });
		}
	}

	/** Google's access token for the service account, good for an hour. One request at a time asks for it. */
	#token(): Promise<string> {
		if (this.#access !== undefined && Date.now() < this.#access.until) return this.#access.token;
		const access = { token: googleToken(this.#account, "firebase.messaging"), until: Date.now() + 50 * 60_000 };
		access.token.catch(() => {
			if (this.#access === access) this.#access = undefined;
		});
		this.#access = access;
		return access.token;
	}
}

/** An answer that trying again would not change. */
class Refused extends Error {}
