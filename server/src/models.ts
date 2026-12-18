// pi-ai models: only the ChatGPT subscription (provider openai-codex), with the token in the credentials file.
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { FileCredentialStore } from "./credentials.ts";

export const PROVIDER = "openai-codex";

export function subscriptionModels(credentialsPath: string) {
	const models = createModels({ credentials: new FileCredentialStore(credentialsPath) });
	models.setProvider(openaiCodexProvider());
	return models;
}
