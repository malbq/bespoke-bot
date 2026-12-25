// What must hold for any conversation, checked over random ones. On a failure fast-check prints the smallest case and
// the seed that repeats it.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import * as fc from "fast-check";
import { type Db, openDb } from "../src/db.ts";
import { Compactor } from "../src/memory/compactor.ts";
import { updateMemory } from "../src/memory/extension.ts";
import { CHAT_ENTRY } from "../src/memory/items.ts";
import { byteLength, truncateBytes } from "../src/memory/text.ts";
import { LINE_BYTES, type MemNode, MemoryTree } from "../src/memory/tree.ts";
import { atEnd, reports } from "./rig.ts";

const words = fc.string({ unit: "grapheme", minLength: 1, maxLength: 900 }).filter((s) => s.trim() !== "");
const author = fc.constantFrom("ana", "bia", "caio", "bot");
/** Batches of messages, each one a compaction. */
const history = fc.array(fc.array(fc.record({ author, text: words }), { maxLength: 12 }), { minLength: 1, maxLength: 5 });
type Entries = Parameters<typeof updateMemory>[2];

async function build(batches: { author: string; text: string }[][], viewCapBytes: number, check: (b: Built) => Promise<void>) {
	const db = await openDb(":memory:");
	try {
		const tree = new MemoryTree(db);
		await tree.init();
		const compactor = new Compactor(createModels(), undefined, () => {});
		const reports: string[] = [];
		const options = { tree, compactor, viewCapBytes, report: (m: string) => reports.push(m) };
		const compact = (entries: Entries) => updateMemory(options, "c", entries, 0, { fallbacks: 0, onRequest: async () => {} });
		let id = 0;
		const entries = batches.map((batch) =>
			batch.map((m) => ({ id: ++id, kind: CHAT_ENTRY, data: { ...m, ts: id * 60_000, messageId: `m${id}` } })),
		) as unknown as Entries[];
		for (const batch of entries) await compact(batch);
		await check({ tree, compact, entries, reports, messages: batches.flat() });
	} finally {
		await db.close();
	}
}
type Built = {
	tree: MemoryTree;
	compact: (entries: Entries) => ReturnType<typeof updateMemory>;
	entries: Entries[];
	reports: string[];
	messages: { author: string; text: string }[];
};

/** The view tells the first `count` messages, each once, in order. */
function assertCovers(view: MemNode[], count: number) {
	let next = 0;
	for (const n of view) {
		assert.equal(n.first_ord, next, "a gap or an overlap in the view");
		next = n.last_ord + 1;
	}
	assert.equal(next, count);
}
async function leaves(tree: MemoryTree, node: MemNode): Promise<MemNode[]> {
	if (node.level === 0) return [node];
	const children = await tree.children("c", node);
	assert.ok(children.length >= 2 && children.length <= 16, `#${node.id} opens in ${children.length}`);
	return (await Promise.all(children.map((c) => leaves(tree, c)))).flat();
}

describe("memory, for any conversation", () => {
	it("keeps every message, once, in order, with its author, under the cap", async () => {
		await fc.assert(
			fc.asyncProperty(history, fc.integer({ min: 300, max: 20_000 }), (batches, cap) =>
				build(batches, cap, async ({ tree, reports, messages }) => {
					const view = await tree.view("c");
					assertCovers(view, messages.length);
					if (view.length > 0 && tree.viewBytes(view) > cap) {
						assert.equal(tree.pickPair(view), undefined, "over the cap with something left to merge");
						assert.ok(reports.some((r) => /over the cap/.test(r)));
					}
					for (const node of view) {
						assert.ok(byteLength(node.text) <= LINE_BYTES);
						const size = 2 ** node.level;
						assert.equal(node.last_ord - node.first_ord + 1, size);
						assert.equal(node.first_ord % size, 0, `#${node.id} is not aligned: the tree is no longer binary`);
						const under = await leaves(tree, node);
						assert.equal(under.length, size, `#${node.id} lost a message`);
						assert.deepEqual(new Set(JSON.parse(node.authors)), new Set(under.map((l) => messages[l.first_ord]?.author)));
						for (const leaf of under) {
							const said = messages[leaf.first_ord];
							assert.ok(said);
							assert.equal(leaf.full_text, said.text.trim());
							assert.ok(leaf.text.startsWith(`${said.author}: `));
						}
					}
				}),
			),
			{ numRuns: 60 },
		);
	});

	it("writes a merge from at most 16 texts, which tell all its messages: lines, or summaries of a multiple of 16", async () => {
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 2, max: 150 }), (count) =>
				build([Array.from({ length: count }, (_, i) => ({ author: "ana", text: `mensagem ${i}` }))], 300, async ({ tree }) => {
					const nodes = await tree.db.all<MemNode>("SELECT * FROM mem_nodes WHERE level > 0");
					assert.ok(nodes.length > 0);
					for (const node of nodes) {
						const sources = await tree.sources("c", node);
						assert.ok(sources.length >= 2 && sources.length <= 16);
						assert.ok(sources.every((s) => s.level % 4 === 0 && (node.level > 4 || s.level === 0)));
						assert.equal(sources[0]?.first_ord, node.first_ord);
						assert.equal(sources.at(-1)?.last_ord, node.last_ord);
						for (const [i, s] of sources.entries()) if (i > 0) assert.equal(s.first_ord, (sources[i - 1]?.last_ord ?? 0) + 1);
					}
				}),
			),
			{ numRuns: 15 },
		);
	});

	it("keeps the start of a message too long to keep whole, without breaking a character", async () => {
		const text = `a${"字".repeat(20_000)}`;
		await build([[{ author: "ana", text }]], 5_000, async ({ tree }) => {
			const full = (await tree.view("c"))[0]?.full_text ?? "";
			assert.ok(byteLength(full) <= 32_768 && byteLength(full) > 32_000);
			assert.ok(full.endsWith("…") && text.startsWith(full.slice(0, -1)), full.slice(-3));
		});
	});

	it("adds nothing when a compaction repeats", async () => {
		await fc.assert(
			fc.asyncProperty(history, (batches) =>
				build(batches, 1_500, async ({ tree, compact, entries }) => {
					const before = await tree.view("c");
					for (const batch of entries) assert.equal((await compact(batch)).lines, 0);
					assert.deepEqual(await tree.view("c"), before);
				}),
			),
			{ numRuns: 30 },
		);
	});
});

describe("the tree", () => {
	const node = (level: number, first_ord: number): MemNode => ({
		...{ id: `${level}.${first_ord}`, level, first_ord, last_ord: first_ord + 2 ** level - 1, first_ts: 0, last_ts: 0 },
		...{ authors: '["ana"]', text: `ana: ${first_ord}`, item_key: null, full_text: null, merged: 0 },
	});

	it("merges first what is oldest for its size, and only two halves of the same whole", () => {
		const tree = new MemoryTree({} as Db);
		const picked = (...view: MemNode[]) => tree.pickPair(view)?.map((n) => n.id);
		const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => node(0, from + i));
		assert.equal(picked(), undefined);
		assert.equal(picked(node(0, 0)), undefined);
		assert.deepEqual(picked(...lines(0, 3)), ["0.0", "0.1"]);
		// Two pairs of the same age for their size: the oldest. One more line, and the lines are older for theirs.
		assert.deepEqual(picked(node(1, 0), node(1, 2), ...lines(4, 7)), ["1.0", "1.2"]);
		assert.deepEqual(picked(node(1, 0), node(1, 2), ...lines(4, 9)), ["0.4", "0.5"]);
		// Neighbours, but halves of different wholes; and halves of one, with a gap between them.
		assert.equal(picked(node(1, 2), node(1, 4)), undefined);
		assert.equal(picked(node(1, 0), node(0, 2)), undefined);
		assert.equal(picked(node(0, 0), node(0, 2)), undefined);
	});

	it("shows a line and a summary with their times and how many messages they tell", async () => {
		const messages = [
			{ author: "ana", text: "oi" },
			{ author: "bia", text: "olá" },
		];
		await build([messages], 1, async ({ tree }) => {
			const [both] = await tree.view("c");
			assert.equal(tree.renderNode(both!), "#1.0 [1970-01-01T00:01Z–00:02Z · 2 msgs] ana: oi | bia: olá");
			const [first] = await tree.children("c", both!);
			assert.equal(tree.renderNode(first!), "#0.0 [1970-01-01T00:01Z] ana: oi");
			assert.deepEqual(JSON.parse(both!.authors), ["ana", "bia"]);
		});
	});
});

describe("a compaction with the compactor's model", () => {
	const messages = (count: number) =>
		Array.from({ length: count }, (_, i) => ({
			id: i + 1,
			kind: CHAT_ENTRY,
			data: { author: "ana", text: `mensagem ${i} ${"x".repeat(200)}`, ts: i * 60_000, messageId: `m${i}` },
		})) as unknown as Entries;

	async function compactor(t: TestContext, answer: () => Promise<ReturnType<typeof fauxAssistantMessage>>) {
		const db = await openDb(":memory:");
		atEnd(t, () => db.close());
		const tree = new MemoryTree(db);
		await tree.init();
		const faux = fauxProvider({ models: [{ id: "faux-1" }] });
		faux.setResponses(Array.from({ length: 500 }, () => answer));
		const models = createModels();
		models.setProvider(faux.provider);
		const errors = reports(t);
		const options = {
			...{ tree, viewCapBytes: 4_000, report: errors.report },
			compactor: new Compactor(models, { provider: faux.getModel().provider, modelId: "faux-1" }, errors.report),
		};
		const asked = { count: 0 };
		const run = {
			fallbacks: 0,
			onRequest: async () => {
				asked.count++;
			},
		};
		return { db, tree, asked, errors, compact: (entries: Entries) => updateMemory(options, "c", entries, 0, run) };
	}

	it("writes several summaries at a time, and none that it would merge right after", async (t) => {
		let writing = 0;
		let most = 0;
		const r = await compactor(t, async () => {
			most = Math.max(most, ++writing);
			await new Promise((resolve) => setImmediate(resolve));
			writing--;
			return fauxAssistantMessage(`ana: ${"resumo ".repeat(50)}`);
		});
		const result = await r.compact(messages(300));
		assert.ok(result.viewBytes <= 4_000);
		const view = new Set((await r.tree.view("c")).map((n) => n.id));
		const summaries = await r.db.all<MemNode>("SELECT * FROM mem_nodes WHERE level > 0");
		assert.equal(r.asked.count, summaries.length);
		assert.equal(result.merges, summaries.length);
		// Every 4th level stays: the ones above are written from it.
		for (const n of summaries) assert.ok(view.has(n.id) || n.level % 4 === 0, `#${n.id} was written for nothing`);
		assert.ok(most > 1 && most <= 8, `${most} at a time`);
	});

	it("that fails midway asks for nothing more, and the next one goes on from what was written", async (t) => {
		const r = await compactor(t, async () => fauxAssistantMessage("ana: resumo"));
		const put = t.mock.method(r.tree, "put");
		put.mock.mockImplementationOnce(async () => {
			throw new Error("disk full");
		}, 10);
		await assert.rejects(r.compact(messages(300)), /disk full/);
		assert.ok(r.asked.count <= 20, `${r.asked.count} requests`);
		assertCovers(await r.tree.view("c"), 300);
		const before = r.asked.count;
		assert.equal((await r.compact(messages(300))).lines, 0);
		const summaries = (await r.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM mem_nodes WHERE level > 0"))!.n;
		assert.ok(r.asked.count - before < summaries, "what was written is not written again");
		assertCovers(await r.tree.view("c"), 300);
	});
});

it("takes from the compactor only a line that says who spoke, and cuts the message itself for the others", async (t) => {
	const faux = fauxProvider({ models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const errors = reports(t);
	const compactor = new Compactor(models, { provider: faux.getModel().provider, modelId: "faux-1" }, errors.report);
	const items = ["ana", "bia", "caio", "davi"].map((author, i) => ({
		key: `${i}`,
		entryId: `${i}`,
		ts: 0,
		author,
		text: `${author} `.repeat(300),
	}));
	const lines = [
		{ i: 2, linha: "Alguém prefere café." },
		{ i: 1, linha: ` bia: ${"x".repeat(600)}` },
		{ i: 0, linha: "ana: prefere chá." },
	];
	faux.setResponses([fauxAssistantMessage(`Aqui está:\n\`\`\`json\n${JSON.stringify(lines)}\n\`\`\``)]);
	const run = { fallbacks: 0, onRequest: async () => {} };
	const [ana, bia, caio, davi] = await compactor.lines(items, run);
	assert.equal(ana, "ana: prefere chá.");
	assert.equal(bia, `bia: ${"x".repeat(LINE_BYTES - 8)}…`);
	assert.match(caio!, /^caio: caio caio .*…$/);
	assert.match(davi!, /^davi: davi davi .*…$/);
	assert.equal(run.fallbacks, 2);

	const gone = new Compactor(models, { provider: "faux", modelId: "outro" }, errors.report);
	assert.match((await gone.lines(items, run))[0]!, /^ana: ana ana .*…$/);
	assert.equal(run.fallbacks, 6);
	assert.deepEqual(errors.take(), ["compactor: unknown model faux/outro"]);
});

describe("text", () => {
	it("cuts on a character boundary, within the limit", async () => {
		await fc.assert(
			fc.property(fc.string({ unit: "grapheme" }), fc.integer({ min: 3, max: 60 }), (text, max) => {
				const cut = truncateBytes(text, max);
				assert.ok(byteLength(cut) <= max);
				assert.equal(cut === text, byteLength(text) <= max, "cut only when it does not fit");
				assert.ok(cut === text || (cut.endsWith("…") && text.startsWith(cut.slice(0, -1))), JSON.stringify(cut));
			}),
		);
	});
});
