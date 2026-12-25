// The path of a message through pi-durable, and what the core adds to it: recovery, failure notices, files, compaction.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { contextSizes } from "../src/core.ts";
import { type Rig, recording, rig, tempDir, toolResults, until } from "./rig.ts";

const toolUse = { stopReason: "toolUse" } as const;

it("splits the context in three equal parts, also in a small window", () => {
	assert.deepEqual(contextSizes(272_000), { limit: 130_000, start: 120_000, keepRecent: 40_000, viewCapBytes: 120_000 });
	assert.deepEqual(contextSizes(100_000), { limit: 80_000, start: 70_000, keepRecent: 23_333, viewCapBytes: 69_999 });
});

describe("a message", () => {
	it("is answered once, also when it is handed over twice", async (t) => {
		const r = await rig(t);
		const prompts: string[] = [];
		r.faux.setResponses([recording(prompts, "Oi, Ana!")]);
		const m = await r.write("ana", "oi");
		await r.core.receive(m);
		await r.core.receive(m);
		await r.idle();
		assert.deepEqual(await r.answers(), ["Oi, Ana!"]);
		assert.deepEqual(
			r.seen.map((s) => s.text),
			["Oi, Ana!"],
		);
		assert.match(r.seen[0]!.id, /^bot:/);
		assert.equal(r.faux.state.callCount, 1);
		assert.match(prompts[0]!, /"\[ana · \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z\] oi"/);
		assert.deepEqual(await r.chatlog.pendingSubmissions(), []);
	});

	it("sent while the bot answers joins that answer", async (t) => {
		const r = await rig(t);
		const asked = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const prompts: string[] = [];
		r.faux.setResponses([
			async () => {
				asked.resolve();
				await held.promise;
				return fauxAssistantMessage("Primeira.");
			},
			recording(prompts, "Sábado às 20h, Bia."),
		]);
		await r.say("ana", "jantar sábado às 20h?");
		await asked.promise;
		await r.say("bia", "que horas é o jantar?");
		held.resolve();
		await r.idle();
		assert.equal(r.faux.state.callCount, 2);
		assert.match(prompts[0]!, /\[ana · [^\]]*\] jantar sábado às 20h\?.*\[bia · [^\]]*\] que horas é o jantar\?/);
		assert.equal((await r.answers()).at(-1), "Sábado às 20h, Bia.");
	});

	it("that a crash left out of the core is handed over at the next start, once", async (t) => {
		const first = await rig(t);
		// In the log, never submitted: the process died between the two.
		await first.write("ana", "ainda está aí?");
		await first.close();
		for (let start = 1; start <= 2; start++) {
			const r = await rig(t, { path: first.path });
			r.faux.setResponses([fauxAssistantMessage("Estou.")]);
			await r.core.recover();
			await r.idle();
			assert.deepEqual(await r.answers(), ["Estou."], `start ${start}`);
			await r.close();
		}
	});

	it("whose answer a stop cut off is answered after the next start", async (t) => {
		const first = await rig(t);
		const asked = Promise.withResolvers<void>();
		first.faux.setResponses([
			(_context, options) =>
				new Promise((resolve) => {
					options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("", { stopReason: "aborted" })));
					asked.resolve();
				}),
		]);
		await first.say("ana", "pergunta longa");
		await asked.promise;
		await first.close();

		const second = await rig(t, { path: first.path });
		second.faux.setResponses([fauxAssistantMessage("Resposta depois da queda.")]);
		assert.equal(second.core.answering, true, "the app shows it from the start");
		assert.deepEqual(await second.answers(), []);
		await second.core.recover();
		// Not `idle`: waiting on the harness makes it go on by itself, and the service has nobody waiting.
		await until(async () => (await second.answers()).length > 0, "the answer");
		assert.deepEqual(await second.answers(), ["Resposta depois da queda."]);
	});

	it("that the model answers with nothing gets nothing in the chat", async (t) => {
		const r = await rig(t);
		r.faux.setResponses([fauxAssistantMessage(" \n")]);
		await r.ask("ana", "ok, obrigada");
		await until(async () => (await r.db.all("SELECT 1 FROM obs_answers")).length === 1);
		assert.deepEqual(r.seen, []);
	});

	it("is answered as the settings say now, not as when the chat began", async (t) => {
		const first = await rig(t, { thinkingLevel: "low" });
		await first.close();
		const second = await rig(t, { path: first.path, thinkingLevel: "high" });
		assert.equal((await second.core.conversation.agent(BG)).thinkingLevel, "high");
	});

	it("shows the bot answering from the start of the run until the answer is in the chat", async (t) => {
		const r = await rig(t);
		const events: unknown[] = [];
		r.core.onAnswering((on) => events.push(on));
		r.core.onMessage((m) => events.push(m.text));
		let during = false;
		r.faux.setResponses([
			() => {
				during = r.core.answering;
				return fauxAssistantMessage(fauxToolCall("reminder_list", {}), toolUse);
			},
			fauxAssistantMessage("Nenhum."),
		]);
		assert.equal(r.core.answering, false);
		await r.say("ana", "algum lembrete?");
		await until(() => events.length >= 3);
		assert.equal(during, true);
		assert.deepEqual(events, [true, "Nenhum.", false]);
	});

	it("reaches the other listeners when one of them breaks", async (t) => {
		const r = await rig(t);
		r.core.onMessage(() => {
			throw new Error("quebrou");
		});
		const heard: string[] = [];
		r.core.onMessage((m) => heard.push(m.text));
		r.faux.setResponses([fauxAssistantMessage("Oi.")]);
		await r.ask("ana", "oi");
		assert.deepEqual(heard, ["Oi."]);
		assert.deepEqual(r.errors.take(), ["listener failed quebrou"]);
	});
});

describe("a failure of the model", () => {
	const failing = (r: Rig, errorMessage: string) =>
		r.faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage })));

	for (const [errorMessage, says] of [
		["401 Unauthorized: token expired", /o login do ChatGPT precisa ser refeito \(bot login\)/],
		["Provider is not configured: openai-codex", /o login do ChatGPT precisa ser refeito \(bot login\)/],
		["400 bad request", /o modelo falhou/],
	] as const) {
		it(`is told in the chat: ${errorMessage}`, async (t) => {
			const r = await rig(t);
			failing(r, errorMessage);
			await r.say("ana", "oi");
			const notice = await until(() => r.seen[0], "the notice");
			assert.match(notice.id, /^falha:/);
			assert.match(notice.text, says);
			assert.match(r.errors.take().join(), /ended without an answer: model_error/);
		});
	}

	it("is told once for the messages that shared it, and the next one is answered", async (t) => {
		const r = await rig(t);
		const asked = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		const failure = fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 bad request" });
		r.faux.setResponses([
			async () => {
				asked.resolve();
				await held.promise;
				return failure;
			},
			...Array.from({ length: 4 }, () => failure),
		]);
		await r.say("ana", "oi");
		await asked.promise;
		await r.say("bia", "e eu?");
		held.resolve();
		await until(async () => (await r.db.all("SELECT 1 FROM obs_answers")).length === 2, "both to settle");
		assert.equal((await r.answers()).length, 1);
		r.errors.take();
		r.faux.setResponses([fauxAssistantMessage("Voltei.")]);
		await r.ask("ana", "e agora?");
		assert.equal((await r.answers()).at(-1), "Voltei.");
	});
});

describe("the group's files", () => {
	// Tools reach the model in the system messages, as pi-durable declares them.
	const fileTools = (context: Context) =>
		context.messages
			.flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []) : []))
			.map((tool) => tool.name)
			.filter((name) => name === "read" || name === "bash");

	it("are out of the bot's reach without a folder", async (t) => {
		const r = await rig(t);
		let offered: string[] | undefined;
		r.faux.setResponses([
			(context) => {
				offered = fileTools(context);
				return fauxAssistantMessage("ok");
			},
		]);
		await r.ask("ana", "oi");
		assert.deepEqual(offered, []);
	});

	it("are read and organized by the bot in their folder", async (t) => {
		const folder = join(await tempDir(t), "arquivos");
		await mkdir(folder);
		await writeFile(join(folder, "lista.txt"), "pão, leite");
		const r = await rig(t, { files: folder });
		const prompts: string[] = [];
		let offered: string[] | undefined;
		r.faux.setResponses([
			(context) => {
				offered = fileTools(context);
				return fauxAssistantMessage([fauxToolCall("read", { path: "lista.txt" }), fauxToolCall("bash", { command: "ls" })], toolUse);
			},
			fauxAssistantMessage(fauxToolCall("bash", { command: "mkdir Mercado && mv lista.txt Mercado/" }), toolUse),
			recording(prompts, "Pão e leite."),
		]);
		await r.ask("ana", "o que tem na lista?");
		assert.deepEqual(await r.answers(), ["Pão e leite."]);
		assert.deepEqual(offered, ["read", "bash"]);
		assert.match(prompts[0]!, /pão, leite/);
		assert.match(prompts[0]!, /lista\.txt\\n/);
		assert.equal(await readFile(join(folder, "Mercado", "lista.txt"), "utf8"), "pão, leite");
	});
});

describe("a compaction", () => {
	const compactions = async (r: Rig) =>
		(await r.db.all<{ reason: string; blocking: number }>("SELECT reason, blocking FROM obs_compactions")).map((c) => ({ ...c }));
	const byPause = { reason: "manual", blocking: 0 };

	it("comes after a pause, also one that began before a restart, and only with something to compact", async (t) => {
		const first = await rig(t, { keepRecentTokens: 1 });
		first.faux.setResponses(["um", "dois"].map((text) => fauxAssistantMessage(text)));
		await first.ask("ana", "um");
		await first.ask("ana", "dois");
		assert.deepEqual(await compactions(first), [], "compacted while the chat was active");
		await first.close();

		// The pause that began before the stop, then one that begins now.
		const second = await rig(t, { path: first.path, keepRecentTokens: 1, idleMs: 1 });
		await second.core.recover();
		await until(async () => (await compactions(second)).length === 1);
		await second.idle();
		assert.equal((await second.core.conversation.context(BG)).head?.kind, "pi.compaction");
		second.faux.setResponses([fauxAssistantMessage("três")]);
		await second.ask("ana", "três");
		await until(async () => (await compactions(second)).length === 2);
		await second.idle();
		assert.deepEqual(await compactions(second), [byPause, byPause]);
		await second.close();

		const third = await rig(t, { path: first.path, keepRecentTokens: 1, idleMs: 1 });
		const compact = t.mock.method(third.core.conversation, "compact");
		await third.core.recover();
		const task = await until(() => compact.mock.calls[0]?.result, "the pause to end");
		await third.core.harness.waitForTask(await task, BG);
		assert.equal((await compactions(third)).length, 2, "nothing was said since the last one");
	});

	it("waits only for what is left of a pause that began before a restart", async (t) => {
		const first = await rig(t);
		first.faux.setResponses([fauxAssistantMessage("um")]);
		await first.ask("ana", "um");
		const last = (await first.core.obs.lastAnswerRequest())!;
		await first.close();
		const second = await rig(t, { path: first.path, idleMs: 600_000, now: () => last + 200_000 });
		const timers = t.mock.method(globalThis, "setTimeout");
		await second.core.recover();
		assert.ok(timers.mock.calls.some((call) => call.arguments[1] === 400_000));
	});

	it("leaves the old messages in the memory, which the bot opens by line and by date", async (t) => {
		const r = await rig(t, { keepRecentTokens: 1, viewCapBytes: 500 });
		r.faux.setResponses(Array.from({ length: 4 }, (_, i) => fauxAssistantMessage(`resposta ${i}`)));
		for (let i = 0; i < 4; i++) await r.ask("ana", `mensagem ${i}`);
		await r.compact();
		const view = await r.core.conversation.context(BG);
		assert.equal(view.head?.kind, "pi.compaction");
		assert.match(JSON.stringify(view.messages), /<memoria>.*ana: mensagem 0/);

		let results: string[] = [];
		const { first_ts } = (await r.db.get<{ first_ts: number }>("SELECT first_ts FROM mem_nodes WHERE id = '0.0'"))!;
		const at = (ms: number) => new Date(first_ts + ms).toISOString();
		const [oldest] = await r.core.tree.view(String(r.core.conversation.id));
		const calls = [
			fauxToolCall("memory_zoom", { id: `#${oldest?.id}` }),
			fauxToolCall("memory_zoom", { id: "0.0" }),
			fauxToolCall("memory_zoom", { id: "9.9" }),
			fauxToolCall("memory_date", { from: at(-60_000), query: "MENSAGEM" }),
			fauxToolCall("memory_date", { from: at(-60_000), limit: 1 }),
			fauxToolCall("memory_date", { from: at(-60_000), query: "100%" }),
			fauxToolCall("memory_date", { from: at(-120_000), to: at(-60_000) }),
			fauxToolCall("memory_date", { from: "ontem" }),
		];
		r.faux.setResponses([
			fauxAssistantMessage(calls, toolUse),
			(context) => {
				results = toolResults(context).map((result) => `${result.isError ? "! " : ""}${result.text}`);
				return fauxAssistantMessage("Achei.");
			},
		]);
		await r.ask("ana", "o que eu disse?");
		const [summary, line, none, found, limited, literal, before, invalid] = results;
		assert.match(summary!, /^#0\.0 \[.*\] ana: mensagem 0\n#0\.1 \[.*\] bot: resposta 0(\n|$)/);
		assert.match(line!, /^#0\.0 \[.*\] ana: mensagem 0$/);
		assert.equal(none, "! Não há linha 9.9 nesta conversa.");
		assert.deepEqual(found!.match(/(ana|bot): .*/g), ["ana: mensagem 0", "ana: mensagem 1", "ana: mensagem 2", "ana: mensagem 3"]);
		assert.equal(limited!.match(/^#/gm)?.length, 1);
		assert.equal(literal, "Nada encontrado.", "% is a character, not a wildcard");
		assert.equal(before, "Nada encontrado.");
		assert.match(invalid!, /^! Data inválida/);
	});

	it("finds a long message by a word of it, shows its start, and opens it whole", async (t) => {
		const r = await rig(t, { keepRecentTokens: 1 });
		const long = `${"muito ".repeat(300)}longa`;
		r.faux.setResponses(["um", "dois"].map((text) => fauxAssistantMessage(text)));
		await r.ask("ana", long);
		await r.ask("ana", "outra");
		await r.compact();
		let results: string[] = [];
		const from = "2020-01-01T00:00Z";
		r.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("memory_date", { from, query: "longa" }), fauxToolCall("memory_zoom", { id: "0.0" })], toolUse),
			(context) => {
				results = toolResults(context).map((result) => result.text);
				return fauxAssistantMessage("Achei.");
			},
		]);
		await r.ask("ana", "o que era longo?");
		assert.match(results[0]!, /^#0\.0 \[.*\] ana: (muito )+.*…\n\(as mensagens que terminam em …/);
		assert.ok(results[0]!.length < 1_300);
		assert.ok(results[1]!.endsWith(`] ana: ${long}`));
	});

	it("waits for the one under way, instead of writing the same summaries again", async (t) => {
		const r = await rig(t, { keepRecentTokens: 1, viewCapBytes: 600, compactor: true });
		r.faux.setResponses(Array.from({ length: 8 }, (_, i) => fauxAssistantMessage(`resposta ${i}`)));
		for (let i = 0; i < 8; i++) await r.ask("ana", `mensagem ${i}`);
		r.faux.setResponses(
			Array.from({ length: 50 }, () => async () => {
				await new Promise((resolve) => setImmediate(resolve));
				return fauxAssistantMessage("ana: resumo");
			}),
		);
		await Promise.all([r.compact(), r.compact()]);
		const count = async (sql: string) => (await r.db.get<{ n: number }>(sql))!.n;
		const written = await count("SELECT COUNT(*) AS n FROM mem_nodes WHERE level > 0");
		assert.ok(written > 0);
		assert.equal(await count("SELECT COUNT(*) AS n FROM obs_requests WHERE purpose = 'merge'"), written);
		assert.deepEqual(await compactions(r), [byPause, byPause]);
	});

	it("keeps what the tools did, and what they answered", async (t) => {
		const r = await rig(t, { keepRecentTokens: 1 });
		r.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("reminder_list", {}), fauxToolCall("reminder_cancel", { id: 7 })], toolUse),
			fauxAssistantMessage("Não há nenhum."),
			fauxAssistantMessage("De nada."),
		]);
		await r.ask("ana", "cancela o lembrete 7");
		await r.ask("ana", "obrigada");
		await r.compact();
		const lines = (await r.core.tree.view(String(r.core.conversation.id))).map((n) => n.text);
		assert.deepEqual(lines.slice(0, 6), [
			"ana: cancela o lembrete 7",
			"bot: → reminder_list({})",
			'bot: → reminder_cancel({"id":7})',
			"ferramenta: reminder_list: Nenhum lembrete pendente.",
			"ferramenta: reminder_cancel (erro): Não há lembrete pendente 7.",
			"bot: Não há nenhum.",
		]);
	});

	it("that fails loses nothing: the messages stay whole, and the next one takes them", async (t) => {
		const r = await rig(t, { keepRecentTokens: 1 });
		r.faux.setResponses(["um", "dois"].map((text) => fauxAssistantMessage(text)));
		await r.ask("ana", "primeira");
		await r.ask("ana", "segunda");
		await r.db.exec("ALTER TABLE mem_nodes RENAME TO mem_fora");
		await r.compact();
		assert.match(r.errors.take().join(), /memory: compaction hook failed no such table: mem_nodes/);
		assert.match(JSON.stringify((await r.core.conversation.context(BG)).messages), /primeira.*segunda/);
		await r.db.exec("ALTER TABLE mem_fora RENAME TO mem_nodes");
		await r.compact();
		assert.match(JSON.stringify((await r.core.conversation.context(BG)).messages), /<memoria>.*ana: primeira/);
		assert.deepEqual(
			(await r.db.all<{ outcome: string }>("SELECT outcome FROM obs_compactions ORDER BY id")).map((c) => c.outcome),
			["failed", "summary"],
		);
	});
});
