// The group's instructions: in the prompt of every request, edited by the bot when asked, and by two people at once.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BOT } from "../src/chatlog.ts";
import { openDb } from "../src/db.ts";
import { applyEdit, INSTRUCTIONS_CHARS, Instructions } from "../src/instructions.ts";
import { atEnd, recording, rig, toolResults } from "./rig.ts";

it("are in every request as they are now, also after a compaction, until someone clears them", async (t) => {
	const r = await rig(t, { keepRecentTokens: 1 });
	const { instructions } = r.core;
	const prompts: string[] = [];
	const asked = async (text: string) => {
		r.faux.setResponses([recording(prompts, "Oi.")]);
		await r.ask("ana", text);
		return prompts.at(-1)!;
	};
	assert.doesNotMatch(await asked("oi"), /Instruções que o grupo/);
	await instructions.edit("ana", 1, () => "Nada de emoji.");
	assert.match(await asked("oi"), /Instruções que o grupo.*Nada de emoji\./);
	await r.compact();
	assert.match(await asked("oi"), /Nada de emoji\./);
	await instructions.edit("ana", 2, () => "");
	await r.compact();
	assert.doesNotMatch(await asked("e agora?"), /Nada de emoji|Instruções que o grupo/);
});

it("are edited by the bot, also twice in one go, and it hears what it got wrong", async (t) => {
	const r = await rig(t);
	await r.core.instructions.edit("ana", 1, () => "Nada de emoji.\nAna não toma café.");
	let results: unknown;
	r.faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("instructions_edit", { new: "Bia é alérgica." }),
				fauxToolCall("instructions_edit", { old: "Nada de emoji.", new: "" }),
				fauxToolCall("instructions_edit", { old: "não está lá", new: "x" }),
			],
			{ stopReason: "toolUse" },
		),
		(context) => {
			results = toolResults(context);
			return fauxAssistantMessage("Guardei.");
		},
	]);
	await r.ask("ana", "lembra disso");
	assert.deepEqual(results, [
		{ text: "Instruções atualizadas.", isError: false },
		{ text: "Instruções atualizadas.", isError: false },
		{ text: "Esse trecho não está nas instruções. Copie-o exatamente como aparece nelas.", isError: true },
	]);
	const now = (await r.core.instructions.current())!;
	assert.deepEqual([now.text, now.person], ["Ana não toma café.\nBia é alérgica.", BOT]);
});

it("change like a file: one exact place, or the end", () => {
	const text = "um\ndois\ntrês dois";
	for (const [edit, wanted] of [
		[{ new: "quatro" }, `${text}\nquatro`],
		[{ old: "", new: "quatro" }, `${text}\nquatro`],
		[{ old: "um\ndois", new: "1\n2" }, "1\n2\ntrês dois"],
		// A line that goes away takes its line break with it; a piece of one does not.
		[{ old: "um", new: "" }, "dois\ntrês dois"],
		[{ old: "\ndois\n", new: "\n" }, "um\ntrês dois"],
		[{ old: "três dois", new: "" }, "um\ndois"],
		[{ old: "três ", new: "" }, "um\ndois\ndois"],
		// Not a pattern: what it puts in is taken as it is.
		[{ old: "um", new: "$&" }, "$&\ndois\ntrês dois"],
	] as const)
		assert.deepEqual(applyEdit(text, edit), { text: wanted }, JSON.stringify(edit));
	for (const [old, wanted] of [
		["b c", "a\nd"],
		["b", "a\n c\nd"],
		["c", "a\nb \nd"],
	] as const)
		assert.deepEqual(applyEdit("a\nb c\nd", { old, new: "" }), { text: wanted }, old);
	assert.deepEqual(applyEdit("", { new: "um" }), { text: "um" });
	assert.deepEqual(applyEdit("", { new: "x".repeat(INSTRUCTIONS_CHARS) }), { text: "x".repeat(INSTRUCTIONS_CHARS) });

	const problem = (edit: { old?: string; new: string }) => (applyEdit(text, edit) as { problem: string }).problem;
	assert.match(problem({ old: "dois", new: "2" }), /mais de uma vez/);
	assert.match(problem({ old: "cinco", new: "5" }), /não está/);
	assert.match(problem({ new: " " }), /Falta o texto/);
	assert.match(problem({ new: "x".repeat(INSTRUCTIONS_CHARS) }), /passariam de/);
	assert.match((applyEdit("aaa", { old: "aa", new: "b" }) as { problem: string }).problem, /mais de uma vez/, "also when they overlap");
});

describe("two edits from the same text", () => {
	/** Instructions whose text is "base", version 1, then "de Ana", version 2; `join` is the model. */
	async function edited(t: TestContext, join?: (instructions: Instructions) => Promise<string | undefined>) {
		const db = await openDb(":memory:");
		atEnd(t, () => db.close());
		const instructions: Instructions = new Instructions(db, join && (() => join(instructions)));
		assert.equal(await instructions.editFrom("1", 1, 0, "base"), "saved");
		assert.equal(await instructions.editFrom("1", 2, 1, "de Ana"), "saved");
		const now = async () => {
			const current = (await instructions.current())!;
			return [current.version, current.text, current.person];
		};
		return { instructions, now };
	}

	it("are joined, again if a third one lands meanwhile", async (t) => {
		const seen: string[] = [];
		const { instructions, now } = await edited(t, async (current) => {
			seen.push((await current.current())!.text);
			if (seen.length === 1) await current.edit("3", 3, () => "de Caio");
			return `junto ${seen.length}`;
		});
		assert.equal(await instructions.editFrom("2", 4, 1, "de Bia"), "merged");
		assert.deepEqual(seen, ["de Ana", "de Caio"]);
		assert.deepEqual(await now(), [4, "junto 2", BOT]);
	});

	it("are a conflict, and nothing is saved, when they cannot be joined", async (t) => {
		const never = await edited(t);
		assert.equal(await never.instructions.editFrom("2", 3, 1, "de Bia"), "conflict", "without a model");
		assert.deepEqual(await never.now(), [2, "de Ana", "1"]);
		for (const answer of [undefined, " \n", "x".repeat(INSTRUCTIONS_CHARS + 1)]) {
			const { instructions, now } = await edited(t, async () => answer);
			assert.equal(await instructions.editFrom("2", 3, 1, "de Bia"), "conflict");
			assert.deepEqual(await now(), [2, "de Ana", "1"]);
		}
		// From a version that never was.
		const { instructions } = await edited(t, async () => "junto");
		assert.equal(await instructions.editFrom("2", 3, 99, "de Bia"), "conflict");
	});

	it("are a conflict when others keep landing", async (t) => {
		let n = 0;
		const { instructions } = await edited(t, async (current) => {
			await current.edit("3", 3, () => `de Caio ${++n}`);
			return "junto";
		});
		assert.equal(await instructions.editFrom("2", 4, 1, "de Bia"), "conflict");
		assert.equal(n, 3);
	});

	it("are one when the text is the same", async (t) => {
		const { instructions, now } = await edited(t, async () => assert.fail("nothing to join"));
		assert.equal(await instructions.editFrom("2", 3, 1, " de Ana\n"), "saved");
		assert.deepEqual(await now(), [2, "de Ana", "1"]);
	});

	it("are joined by the bot's model, and a failure of it is reported", async (t) => {
		const r = await rig(t);
		const { instructions } = r.core;
		await instructions.editFrom("1", 1, 0, "base");
		await instructions.editFrom("1", 2, 1, "de Ana");
		const prompts: string[] = [];
		r.faux.setResponses([recording(prompts, "de Ana\nde Bia"), fauxAssistantMessage("", { stopReason: "error", errorMessage: "503" })]);
		assert.equal(await instructions.editFrom("2", 3, 1, "de Bia"), "merged");
		assert.equal((await instructions.current())?.text, "de Ana\nde Bia");
		assert.match(prompts[0]!, /<partida>\\nbase\\n.*<salva_primeiro>\\nde Ana\\n.*<chegou_por_ultimo>\\nde Bia\\n/);
		assert.equal(await instructions.editFrom("2", 4, 1, "de Caio"), "conflict");
		assert.deepEqual(r.errors.take(), ["instructions: error 503"]);
		assert.deepEqual(
			(await r.db.all<{ purpose: string; stop: string }>("SELECT purpose, stop FROM obs_requests ORDER BY id")).map((q) => [
				q.purpose,
				q.stop,
			]),
			[
				["instructions", "stop"],
				["instructions", "error"],
			],
		);
	});
});
