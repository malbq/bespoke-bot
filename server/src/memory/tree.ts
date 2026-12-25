// The summary tree, UniiChat style. Leaves are lines (one per memory item); two sibling nodes of the same level merge
// into a node one level up. The view is every node not merged into another, oldest first. A node that would be merged as
// soon as it was written is never written (`plan`), so a summary may open straight into nodes several levels below.
//
// The tree is derived from pi-durable's transcript, except for leaves imported from elsewhere (item_key "grok:…"), which
// exist only here: do not drop the mem_ tables. It lives in our own tables, beside pi's in the same file, because hooks cannot commit pi documents.
import type { Db } from "../db.ts";
import { formatRange } from "../time.ts";
import type { MemoryItem } from "./items.ts";
import { byteLength, truncateBytes } from "./text.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS mem_nodes (
	conversation TEXT NOT NULL,
	id TEXT NOT NULL,            -- "<level>.<first leaf ord>"
	level INTEGER NOT NULL,
	first_ord INTEGER NOT NULL,
	last_ord INTEGER NOT NULL,
	first_ts INTEGER NOT NULL,
	last_ts INTEGER NOT NULL,
	authors TEXT NOT NULL,       -- JSON array, who spoke under this node
	text TEXT NOT NULL,          -- the line or summary, at most LINE_BYTES
	item_key TEXT,               -- leaves: the memory item
	full_text TEXT,              -- leaves: the original text, for zoom
	merged INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (conversation, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS mem_nodes_item ON mem_nodes(conversation, item_key) WHERE item_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS mem_nodes_view ON mem_nodes(conversation, merged, first_ord);
CREATE INDEX IF NOT EXISTS mem_nodes_ts ON mem_nodes(conversation, level, first_ts);
`;

export const LINE_BYTES = 512;
const FULL_TEXT_BYTES = 32_768;
/** What a summary takes on average, over the first 1,434: the guess for one not written yet. */
const SUMMARY_BYTES = 408;
/** The levels whose nodes the summaries above are written from: 0, 4, 8 and so on. */
const SOURCE_STEP = 4;

export type MemNode = {
	id: string;
	level: number;
	first_ord: number;
	last_ord: number;
	first_ts: number;
	last_ts: number;
	authors: string;
	text: string;
	item_key: string | null;
	full_text: string | null;
	merged: number;
};

const nodeSize = (n: Pick<MemNode, "level">) => 2 ** n.level;
/** The level a summary is written from: the nearest source level below it. */
export const sourceLevel = (n: Pick<MemNode, "level">) => n.level - 1 - ((n.level - 1) % SOURCE_STEP);

export class MemoryTree {
	readonly db: Db;
	constructor(db: Db) {
		this.db = db;
	}
	async init() {
		await this.db.exec(SCHEMA);
	}

	/** Items not yet in the tree, so a compaction that runs twice adds nothing the second time. */
	async newItems(conversation: string, items: MemoryItem[]) {
		const out: MemoryItem[] = [];
		for (const item of items) {
			const row = await this.db.get("SELECT 1 AS x FROM mem_nodes WHERE conversation = ? AND item_key = ?", conversation, item.key);
			if (row === undefined) out.push(item);
		}
		return out;
	}

	/** Appends leaves, in order, after the newest one. */
	async addLeaves(conversation: string, leaves: { item: MemoryItem; line: string }[]) {
		await this.db.transaction(async (tx) => {
			const last = await tx.get<{ ord: number | null }>("SELECT MAX(last_ord) AS ord FROM mem_nodes WHERE conversation = ?", conversation);
			let ord = (last?.ord ?? -1) + 1;
			for (const { item, line } of leaves) {
				const exists = await tx.get("SELECT 1 AS x FROM mem_nodes WHERE conversation = ? AND item_key = ?", conversation, item.key);
				if (exists !== undefined) continue;
				await tx.run(
					`INSERT INTO mem_nodes (conversation, id, level, first_ord, last_ord, first_ts, last_ts, authors, text, item_key, full_text)
					 VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
					conversation,
					`0.${ord}`,
					ord,
					ord,
					item.ts,
					item.ts,
					JSON.stringify([item.author]),
					line,
					item.key,
					truncateBytes(item.text, FULL_TEXT_BYTES),
				);
				ord++;
			}
		});
	}

	view(conversation: string) {
		return this.db.all<MemNode>("SELECT * FROM mem_nodes WHERE conversation = ? AND merged = 0 ORDER BY first_ord", conversation);
	}
	node(conversation: string, id: string) {
		return this.db.get<MemNode>("SELECT * FROM mem_nodes WHERE conversation = ? AND id = ?", conversation, id);
	}
	/** What is right under a node: the highest nodes that together tell all of it. At most 16; none under a line. */
	async children(conversation: string, node: MemNode): Promise<MemNode[]> {
		const below = await this.db.all<MemNode>(
			"SELECT * FROM mem_nodes WHERE conversation = ? AND level < ? AND first_ord BETWEEN ? AND ? ORDER BY first_ord, level DESC",
			conversation,
			node.level,
			node.first_ord,
			node.last_ord,
		);
		const out: MemNode[] = [];
		for (const n of below) if (n.first_ord === (out.at(-1)?.last_ord ?? node.first_ord - 1) + 1) out.push(n);
		return out;
	}
	/**
	 * What a summary is written from. Up to 16 messages come as their lines, 32 to 256 as the summaries of 16, and so on:
	 * never more than 16 texts. Summarizing summaries at every level loses about half of the figures at each one.
	 */
	sources(conversation: string, node: MemNode) {
		return this.db.all<MemNode>(
			"SELECT * FROM mem_nodes WHERE conversation = ? AND level = ? AND first_ord BETWEEN ? AND ? ORDER BY first_ord",
			conversation,
			sourceLevel(node),
			node.first_ord,
			node.last_ord,
		);
	}
	/** Lines in a time range, optionally containing `query`, oldest first. */
	search(conversation: string, from: number, to: number, query: string | undefined, limit: number) {
		const like = query ? `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%` : "%";
		return this.db.all<MemNode>(
			`SELECT * FROM mem_nodes WHERE conversation = ? AND level = 0 AND first_ts BETWEEN ? AND ?
			 AND (full_text LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\') ORDER BY first_ord LIMIT +?`,
			conversation,
			from,
			to,
			like,
			like,
			limit,
		);
	}

	/**
	 * The pair to merge next, or undefined. Only siblings merge: same level, adjacent, and the left one aligned to twice
	 * its size, so the tree stays binary. Of those, the pair oldest relative to its size goes first: its distance from
	 * the newest line divided by its size; on a tie, the oldest.
	 */
	pickPair(view: MemNode[]): [MemNode, MemNode] | undefined {
		const newest = view.at(-1)?.last_ord ?? 0;
		let best: { pair: [MemNode, MemNode]; score: number } | undefined;
		for (const [i, a] of view.entries()) {
			const b = view[i + 1];
			if (b === undefined) break;
			const size = nodeSize(a);
			if (a.level !== b.level || a.first_ord % (2 * size) !== 0 || b.first_ord !== a.last_ord + 1) continue;
			const score = (newest - b.last_ord) / size;
			if (best === undefined || score > best.score) best = { pair: [a, b], score };
		}
		return best?.pair;
	}

	/**
	 * The summaries that bring the view under `cap`, still without their texts: only the ones that stay in it, and the
	 * source levels, which the ones above are written from. A size not known yet is a guess, so the view may take another
	 * round; nothing comes back when it fits or nothing can merge.
	 */
	plan(view: MemNode[], cap: number): MemNode[] {
		const nodes = [...view];
		const texts = new Map(view.map((n) => [n, byteLength(n.text)]));
		const text = (n: MemNode) => texts.get(n) ?? 0;
		const bytes = (n: MemNode) => text(n) + byteLength(this.renderNode({ ...n, text: "" })) + 1;
		const summaries: MemNode[] = [];
		let total = this.viewBytes(view);
		while (total > cap) {
			const pair = this.pickPair(nodes);
			if (pair === undefined) break;
			const [a, b] = pair;
			const both: MemNode = {
				id: `${a.level + 1}.${a.first_ord}`,
				level: a.level + 1,
				first_ord: a.first_ord,
				last_ord: b.last_ord,
				first_ts: a.first_ts,
				last_ts: b.last_ts,
				authors: JSON.stringify([...new Set([...JSON.parse(a.authors), ...JSON.parse(b.authors)])]),
				text: "",
				item_key: null,
				full_text: null,
				merged: 0,
			};
			texts.set(both, Math.min(SUMMARY_BYTES, text(a) + text(b)));
			total += bytes(both) - bytes(a) - bytes(b);
			nodes.splice(nodes.indexOf(a), 2, both);
			summaries.push(both);
		}
		const stays = new Set(nodes);
		return summaries.filter((n) => stays.has(n) || n.level % SOURCE_STEP === 0);
	}

	/** Stores a summary, which takes the place in the view of everything under it. */
	async put(conversation: string, node: MemNode) {
		await this.db.transaction(async (tx) => {
			await tx.run(
				"UPDATE mem_nodes SET merged = 1 WHERE conversation = ? AND merged = 0 AND first_ord BETWEEN ? AND ?",
				conversation,
				node.first_ord,
				node.last_ord,
			);
			await tx.run(
				`INSERT INTO mem_nodes (conversation, id, level, first_ord, last_ord, first_ts, last_ts, authors, text)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				conversation,
				node.id,
				node.level,
				node.first_ord,
				node.last_ord,
				node.first_ts,
				node.last_ts,
				node.authors,
				node.text,
			);
		});
	}

	renderNode(n: MemNode) {
		const count = n.last_ord - n.first_ord + 1;
		const meta = count === 1 ? formatRange(n.first_ts, n.last_ts) : `${formatRange(n.first_ts, n.last_ts)} · ${count} msgs`;
		return `#${n.id} [${meta}] ${n.text}`;
	}

	render(view: MemNode[]) {
		const lines = view.map((n) => this.renderNode(n));
		return [
			"<memoria>",
			"Memória desta conversa, da mais antiga para a mais nova. Cada linha diz quem falou. Linhas com “msgs” resumem várias mensagens: use memory_zoom com o #id para ver o que está embaixo, e memory_date para procurar por data ou texto.",
			...lines,
			"</memoria>",
		].join("\n");
	}
	viewBytes(view: MemNode[]) {
		return byteLength(this.render(view));
	}
}
