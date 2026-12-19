// What must hold for any conversation, checked over random ones. On a failure fast-check prints the smallest case and
// the seed that repeats it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { openDb } from "../src/db.ts";
import { Compactor } from "../src/memory/compactor.ts";
import { updateMemory } from "../src/memory/extension.ts";
import { CHAT_ENTRY } from "../src/memory/items.ts";
import { byteLength, formatTime, parseLocalTime, truncateBytes } from "../src/memory/text.ts";
import { LINE_BYTES, type MemNode, MemoryTree } from "../src/memory/tree.ts";

const TZ = "America/Sao_Paulo";
const words = fc.string({ unit: "grapheme", minLength: 1, maxLength: 900 }).filter((s) => s.trim() !== "");
const author = fc.constantFrom("ana", "bia", "caio", "bot");
/** Batches of messages, each one a compaction. */
const history = fc.array(fc.array(fc.record({ author, text: words }), { maxLength: 12 }), { minLength: 1, maxLength: 5 });
type Entries = Parameters<typeof updateMemory>[2];

async function build(batches: { author: string; text: string }[][], viewCapBytes: number, check: (b: Built) => Promise<void>) {
	const db = await openDb(":memory:");
	try {
		const tree = new MemoryTree(db, TZ);
		await tree.init();
		const compactor = new Compactor(
			() => assert.fail("no model in this test"),
			undefined,
			TZ,
			() => {},
		);
		const reports: string[] = [];
		const options = { tree, compactor, viewCapBytes, report: (m: string) => reports.push(m) };
		const compact = (entries: Entries) => updateMemory(options, "c", entries, 0, { fallbacks: 0, onRequest: async () => {} });
		let id = 0;
		const entries = batches.map((batch) =>
			batch.map((m) => ({ id: ++id, kind: CHAT_ENTRY, data: { ...m, ts: id * 60_000, messageId: `m${id}`, chat: "c" } })),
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
						assert.deepEqual(new Set(JSON.parse(node.authors)), new Set(under.map((l) => messages[l.first_ord].author)));
						for (const leaf of under) {
							const said = messages[leaf.first_ord];
							assert.equal(leaf.full_text, said.text.trim());
							assert.ok(leaf.text.startsWith(`${said.author}: `));
						}
					}
				}),
			),
			{ numRuns: 60 },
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

	it("gives a branch exactly what was said up to its message", async () => {
		await fc.assert(
			fc.asyncProperty(history, fc.nat(60), (batches, at) =>
				build(batches, 1_500, async ({ tree, messages }) => {
					await tree.copyUntil("c", "branch", at);
					assertCovers(await tree.view("branch"), Math.min(at, messages.length));
				}),
			),
			{ numRuns: 60 },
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

	it("reads back the local time it writes, in any zone", async () => {
		const zone = fc.constantFrom(TZ, "UTC", "America/New_York", "Asia/Kolkata", "Australia/Lord_Howe");
		await fc.assert(
			fc.property(fc.integer({ min: 0, max: 4_000_000_000_000 }), zone, (ts, tz) => {
				const written = formatTime(ts, tz);
				assert.equal(formatTime(parseLocalTime(written, tz), tz), written);
			}),
		);
	});
});
