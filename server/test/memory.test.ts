// What must hold for any conversation, checked over random ones. On a failure fast-check prints the smallest case and
// the seed that repeats it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import * as fc from "fast-check";
import { openDb } from "../src/db.ts";
import { Compactor } from "../src/memory/compactor.ts";
import { updateMemory } from "../src/memory/extension.ts";
import { CHAT_ENTRY } from "../src/memory/items.ts";
import { byteLength, truncateBytes } from "../src/memory/text.ts";
import { LINE_BYTES, type MemNode, MemoryTree } from "../src/memory/tree.ts";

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
	assert.equal(children.length, 2, `#${node.id} lost a child`);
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
						const [a, b] = await tree.children("c", node);
						assert.ok(a && b);
						const sources = await tree.sources("c", a, b);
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

describe("text", () => {
	it("cuts on a character boundary, within the limit", async () => {
		await fc.assert(
			fc.property(fc.string({ unit: "grapheme" }), fc.integer({ min: 3, max: 60 }), (text, max) => {
				const cut = truncateBytes(text, max);
				assert.ok(byteLength(cut) <= max);
				assert.ok(cut === text || (cut.endsWith("…") && text.startsWith(cut.slice(0, -1))), JSON.stringify(cut));
			}),
		);
	});
});
