// pi-ai models: only the ChatGPT subscription (provider openai-codex), with the token in the credentials file.
import { createModels, type Models, type ModelsSimpleStreamOptions } from "@earendil-works/pi-ai/models";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { FileCredentialStore } from "./credentials.ts";
import type { PlanLimits } from "./obs.ts";

export const PROVIDER = "openai-codex";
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
	models.setProvider(openaiCodexProvider());
	if (onLimits === undefined) return models;
	// Only SSE responses carry the plan's use in their headers; the default transport, a WebSocket, has none.
	const observed = (options: ModelsSimpleStreamOptions | undefined): ModelsSimpleStreamOptions => ({
		...options,
		transport: "sse",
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
