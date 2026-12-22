// When the evaluation with the real model is worth its cost: only if what the model gets changed since it last passed,
// and a few times a day at most.
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { ChatLog } from "../src/chatlog.ts";
import { Core } from "../src/core.ts";
import { openDb } from "../src/db.ts";

const MAX_RUNS_PER_DAY = 3;

/** One evaluation that used the model. */
export type EvalRun = { at: string; fingerprint: string; passed: boolean };

/**
 * A hash of a whole request as the model would get it (prompt, tools, a message), taken with the faux provider, and of
 * `extra`: the cases and the model. Code that changes none of it keeps the hash.
 */
export async function fingerprint(extra: unknown): Promise<string> {
	const db = await openDb(":memory:");
	const chatlog = new ChatLog(db);
	const ana = String((await chatlog.addPerson("ana"))?.id);
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 272_000 }] });
	const models = createModels();
	models.setProvider(faux.provider);
	let request: unknown;
	faux.setResponses([
		(context) => {
			request = context;
			return fauxAssistantMessage("ok");
		},
	]);
	const ts = Date.UTC(2026, 0, 1);
	const core = await Core.open({
		db,
		chatlog,
		models,
		model: { provider: faux.getModel().provider, modelId: "faux-1" },
		// Never called: only so its tool is in the request.
		pluggy: { clientId: "-", clientSecret: "-" },
		now: () => ts,
	});
	try {
		await core.instructions.edit(ana, ts, () => "Seja breve.");
		await core.receive((await chatlog.append({ id: "m1", author: ana, text: "oi", ts, utc_offset: -180 })).message);
		await core.harness.waitForIdle(BACKGROUND_CONTEXT);
	} finally {
		await core.close();
	}
	if (request === undefined) throw new Error("the model was never asked");
	const text = JSON.stringify({ request, extra }, (_key, value) => (value instanceof RegExp ? String(value) : value));
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** `skip`: this already passed. `limit`: it needs a run, but today's are spent. */
export function decide(history: EvalRun[], current: string, now: number): "run" | "skip" | "limit" {
	if (history.findLast((r) => r.fingerprint === current)?.passed) return "skip";
	const today = history.filter((r) => now - Date.parse(r.at) < 86_400_000);
	return today.length >= MAX_RUNS_PER_DAY ? "limit" : "run";
}
