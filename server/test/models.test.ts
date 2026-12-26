// The one way to the model: nothing leaves this machine that the ChatGPT login does not allow.
import assert from "node:assert/strict";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { StreamOptions } from "@earendil-works/pi-ai";
import { FileCredentialStore } from "../src/credentials.ts";
import { Compactor } from "../src/memory/compactor.ts";
import type { MemNode } from "../src/memory/tree.ts";
import { subscriptionModels, TEST_MODEL } from "../src/models.ts";
import { reports, tempDir } from "./rig.ts";

async function loggedIn(t: TestContext) {
	const path = join(await tempDir(t), "credentials.json");
	const expires = Date.now() + 3_600_000;
	await new FileCredentialStore(path).modify("openai", async () => ({ type: "oauth", access: "x", refresh: "y", expires }));
	return subscriptionModels(path);
}

it("asks again when the model is busy, before a text is cut for good", async (t) => {
	const item = {
		type: "message",
		id: "m",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "Ana prefere chá." }],
	};
	const events = [
		{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: "r", status: "completed", output: [item] } },
	];
	const answers = [
		new Response("{}", { status: 503, headers: { "retry-after-ms": "1" } }),
		new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } }),
	];
	t.mock.method(globalThis, "fetch", async () => answers.shift());
	const errors = reports(t);
	const compactor = new Compactor(await loggedIn(t), TEST_MODEL, errors.report);
	const run = { fallbacks: 0, onRequest: async () => {} };
	const node = { first_ts: 0, last_ts: 0, text: "ana: prefiro chá" } as MemNode;
	assert.equal(await compactor.merge([node, node], run), "Ana prefere chá.");
	assert.equal(run.fallbacks, 0);
});

it("sends only what the ChatGPT login allows, whoever asks", async (t) => {
	const models = await loggedIn(t);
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
