// The one way to the model: nothing leaves this machine that the ChatGPT login does not allow.
import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import type { StreamOptions } from "@earendil-works/pi-ai";
import { FileCredentialStore } from "../src/credentials.ts";
import { subscriptionModels, TEST_MODEL } from "../src/models.ts";
import { tempDir } from "./rig.ts";

it("sends only what the ChatGPT login allows, whoever asks", async (t) => {
	const path = join(await tempDir(t), "credentials.json");
	await new FileCredentialStore(path).modify("openai", async () => ({
		type: "oauth",
		access: "x",
		refresh: "y",
		expires: Date.now() + 3_600_000,
	}));
	const models = subscriptionModels(path);
	const luna = models.getModel(TEST_MODEL.provider, TEST_MODEL.modelId)!;
	const sent: string[] = [];
	const ask = async (change: object, model = luna) => {
		const options: StreamOptions = {
			fetch: async (url) => {
				sent.push(String(url));
				return new Response("{}", { status: 400 });
			},
			onPayload: (body) => ({ ...(body as object), ...change }),
		};
		const context = { messages: [{ role: "user" as const, content: "oi", timestamp: 0 }] };
		const answers = [await models.completeSimple(model, context, options), await models.complete(model, context, options)];
		return answers.map((a) => a.errorMessage).join("\n");
	};

	assert.doesNotMatch(await ask({}), /not sent/);
	assert.deepEqual(sent.splice(0), Array(2).fill("https://api.openai.com/v1/responses"));

	assert.match(await ask({ prompt_cache_options: { ttl: "12h" } }), /(not sent, .*: prompt_cache_options(\n|$)){2}/);
	assert.match(await ask({ store: true, stream: false }), /: store, stream/);
	assert.match(await ask({}, { ...luna, baseUrl: "https://chatgpt.com/backend-api/codex" }), /: https:\/\/chatgpt\.com/);
	assert.deepEqual(sent, [], "refused before it leaves");
});
