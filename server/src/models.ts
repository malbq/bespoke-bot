// pi-ai models: only the ChatGPT subscription, by OpenAI's login for other programs ("Sign in with ChatGPT"), with the
// token in the credentials file.
import type { StreamOptions } from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { FileCredentialStore } from "./credentials.ts";

export const PROVIDER = "openai";
/** The model of the automated tests with the real model (evaluation, live test): the one that spends least. The app
 * uses BOT_MODEL. */
export const TEST_MODEL = { provider: PROVIDER, modelId: "gpt-6-luna" };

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

export function subscriptionModels(credentialsPath: string): Models {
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
