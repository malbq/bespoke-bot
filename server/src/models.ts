// pi-ai models: only the ChatGPT subscription, by OpenAI's login for other programs ("Sign in with ChatGPT"), with the
// token in the credentials file.
import type { StreamOptions } from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { FileCredentialStore } from "./credentials.ts";
import type { PlanLimits } from "./obs.ts";

export const PROVIDER = "openai";
/** The model of the automated tests with the real model (evaluation, live test): the one that spends least. The app
 * uses BOT_MODEL. */
export const TEST_MODEL = { provider: PROVIDER, modelId: "gpt-6-luna" };

/** The plan's use from the provider's response headers; undefined when they are missing. */
export function planLimits(headers: Record<string, string>): PlanLimits | undefined {
	const n = (name: string) => Number(headers[`x-codex-${name}`] ?? Number.NaN);
	const limits = {
		plan: headers["x-codex-plan-type"] ?? null,
		shortPercent: n("primary-used-percent"),
		shortMinutes: n("primary-window-minutes"),
		shortResetAt: n("primary-reset-at") * 1000,
		longPercent: n("secondary-used-percent"),
		longMinutes: n("secondary-window-minutes"),
		longResetAt: n("secondary-reset-at") * 1000,
	};
	return Object.values(limits).some((v) => Number.isNaN(v)) ? undefined : limits;
}

/** Where OpenAI lets this login be used, and the fields the bot sends. A new one comes in after a look at the ones it refuses. */
const API = "https://api.openai.com/v1";
const FIELDS = [
	"model",
	"input",
	"store",
	"stream",
	"include",
	"reasoning",
	"text",
	"tools",
	"tool_choice",
	"parallel_tool_calls",
	"prompt_cache_key",
];

/** Throws before a request leaves, from the bot or from any script, when it is not as the login's docs ask. */
function allowed(body: object, baseUrl: string) {
	const { store, stream } = body as Record<string, unknown>;
	const wrong = Object.entries(body).flatMap(([field, value]) => (value === undefined || FIELDS.includes(field) ? [] : [field]));
	if (baseUrl !== API) wrong.push(baseUrl);
	if (store !== false) wrong.push("store");
	if (stream !== true) wrong.push("stream");
	if (wrong.length > 0)
		throw new Error(
			`not sent, check it in the docs of the ChatGPT login first (architecture skill, "Serviços de fora"): ${wrong.join(", ")}`,
		);
}

export function subscriptionModels(credentialsPath: string, onLimits?: (limits: PlanLimits) => void): Models {
	const models = createModels({ credentials: new FileCredentialStore(credentialsPath) });
	const provider = openaiProvider();
	const watched = <T extends StreamOptions>(options: T | undefined) =>
		({
			...options,
			onPayload: async (payload, model) => {
				const body = (await options?.onPayload?.(payload, model)) ?? payload;
				allowed(body as object, model.baseUrl);
				return body;
			},
			onResponse: async (response, model) => {
				const limits = planLimits(response.headers);
				if (limits !== undefined) onLimits?.(limits);
				await options?.onResponse?.(response, model);
			},
		}) satisfies StreamOptions as T;
	const guarded: typeof provider = {
		...provider,
		// Without the provider's other way in, a key of the paid API.
		auth: { oauth: provider.auth.oauth },
		stream: (model, context, options) => provider.stream(model, context, watched(options)),
		streamSimple: (model, context, options) => provider.streamSimple(model, context, watched(options)),
	};
	models.setProvider(guarded);
	return models;
}
