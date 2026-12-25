// pi-ai models: only the ChatGPT subscription, by OpenAI's login for other programs ("Sign in with ChatGPT"), with the
// token in the credentials file.
import { createModels, type Models, type ModelsSimpleStreamOptions } from "@earendil-works/pi-ai/models";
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

export function subscriptionModels(credentialsPath: string, onLimits?: (limits: PlanLimits) => void): Models {
	const models = createModels({ credentials: new FileCredentialStore(credentialsPath) });
	const { auth, ...provider } = openaiProvider();
	// Without the provider's other way in, a key of the paid API.
	models.setProvider({ ...provider, auth: { oauth: auth.oauth } });
	if (onLimits === undefined) return models;
	const observed = (options: ModelsSimpleStreamOptions | undefined): ModelsSimpleStreamOptions => ({
		...options,
		onResponse: async (response, model) => {
			const limits = planLimits(response.headers);
			if (limits !== undefined) onLimits(limits);
			await options?.onResponse?.(response, model);
		},
	});
	const { streamSimple, completeSimple } = models;
	models.streamSimple = (model, context, options) => streamSimple.call(models, model, context, observed(options));
	models.completeSimple = (model, context, options) => completeSimple.call(models, model, context, observed(options));
	return models;
}
