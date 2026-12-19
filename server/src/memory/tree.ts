// The summary tree, UniiChat style. Leaves are lines (one per memory item); two sibling nodes of the same level merge
// into a node one level up. The view is every node not merged into another, oldest first.
//
// The tree is derived from pi-durable's transcript, which stays the source: the mem_ tables can be dropped and rebuilt.
// It lives in our own tables, beside pi's in the same file, because hooks cannot commit pi documents.
import type { Db } from "../db.ts";
import type { MemoryItem } from "./items.ts";
import { byteLength, formatRange } from "./text.ts";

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

export const nodeSize = (n: Pick<MemNode, "level">) => 2 ** n.level;

export class MemoryTree {
	readonly db: Db;
	readonly timeZone: string;
	constructor(db: Db, timeZone: string) {
		this.db = db;
		this.timeZone = timeZone;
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
			const last = await tx.get<{ ord: number | null }>(
				"SELECT MAX(last_ord) AS ord FROM mem_nodes WHERE conversation = ?",
				conversation,
			);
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
					Buffer.from(item.text).subarray(0, FULL_TEXT_BYTES).toString(),
				);
				ord++;
			}
		});
	}

	/**
	 * Gives a fork the memory its parent had at the fork entry: every node whose leaves all come from entries up to
	 * `atEntry`. A node whose parent is not copied becomes part of the fork's view again. Leaves keep their item keys,
	 * so the fork's next compaction does not add them twice.
	 */
	async copyUntil(from: string, to: string, atEntry: number) {
		await this.db.transaction(async (tx) => {
			const row = await tx.get<{ ord: number | null }>(
				`SELECT MAX(last_ord) AS ord FROM mem_nodes WHERE conversation = ? AND level = 0
				 AND CAST(substr(item_key, 1, instr(item_key, '#') - 1) AS INTEGER) <= ?`,
				from,
				atEntry,
			);
			if (row?.ord === null || row?.ord === undefined) return;
			await tx.run(
				`INSERT OR IGNORE INTO mem_nodes (conversation, id, level, first_ord, last_ord, first_ts, last_ts, authors, text, item_key, full_text, merged)
				 SELECT ?, id, level, first_ord, last_ord, first_ts, last_ts, authors, text, item_key, full_text, merged
				 FROM mem_nodes WHERE conversation = ? AND last_ord <= ?`,
				to,
				from,
				row.ord,
			);
			await tx.run(
				`UPDATE mem_nodes AS n SET merged = 0 WHERE conversation = ? AND merged = 1 AND NOT EXISTS (
				   SELECT 1 FROM mem_nodes p WHERE p.conversation = n.conversation AND p.level = n.level + 1
				   AND p.first_ord <= n.first_ord AND p.last_ord >= n.last_ord)`,
				to,
			);
		});
	}

	view(conversation: string) {
		return this.db.all<MemNode>("SELECT * FROM mem_nodes WHERE conversation = ? AND merged = 0 ORDER BY first_ord", conversation);
	}
	node(conversation: string, id: string) {
		return this.db.get<MemNode>("SELECT * FROM mem_nodes WHERE conversation = ? AND id = ?", conversation, id);
	}
	async children(conversation: string, node: MemNode): Promise<MemNode[]> {
		if (node.level === 0) return [];
		const half = nodeSize(node) / 2;
		const ids = [`${node.level - 1}.${node.first_ord}`, `${node.level - 1}.${node.first_ord + half}`];
		const out: MemNode[] = [];
		for (const id of ids) {
			const child = await this.node(conversation, id);
			if (child) out.push(child);
		}
		return out;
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
		if (view.length < 2) return undefined;
		const newest = view[view.length - 1].last_ord;
		let best: { pair: [MemNode, MemNode]; score: number } | undefined;
		for (let i = 0; i + 1 < view.length; i++) {
			const [a, b] = [view[i], view[i + 1]];
			const size = nodeSize(a);
			if (a.level !== b.level || a.first_ord % (2 * size) !== 0 || b.first_ord !== a.last_ord + 1) continue;
			const score = (newest - b.last_ord) / size;
			if (best === undefined || score > best.score) best = { pair: [a, b], score };
		}
		return best?.pair;
	}

	/** Stores the merge of `a` and `b`; false when another compaction merged either of them meanwhile. */
	async merge(conversation: string, a: MemNode, b: MemNode, text: string): Promise<boolean> {
		return this.db.transaction(async (tx) => {
			const live = await tx.all<{ id: string }>(
				"SELECT id FROM mem_nodes WHERE conversation = ? AND id IN (?, ?) AND merged = 0",
				conversation,
				a.id,
				b.id,
			);
			if (live.length !== 2) return false;
			const authors = [...new Set([...JSON.parse(a.authors), ...JSON.parse(b.authors)])];
			await tx.run(
				`INSERT INTO mem_nodes (conversation, id, level, first_ord, last_ord, first_ts, last_ts, authors, text)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				conversation,
				`${a.level + 1}.${a.first_ord}`,
				a.level + 1,
				a.first_ord,
				b.last_ord,
				a.first_ts,
				b.last_ts,
				JSON.stringify(authors),
				text,
			);
			await tx.run("UPDATE mem_nodes SET merged = 1 WHERE conversation = ? AND id IN (?, ?)", conversation, a.id, b.id);
			return true;
		});
	}

	renderNode(n: MemNode) {
		const count = n.last_ord - n.first_ord + 1;
		const meta = count === 1 ? formatRange(n.first_ts, n.last_ts, this.timeZone) : `${formatRange(n.first_ts, n.last_ts, this.timeZone)} · ${count} msgs`;
		return `#${n.id} [${meta}] ${n.text}`;
	}

	render(view: MemNode[]) {
		const lines = view.map((n) => this.renderNode(n));
		return [
			"<memoria>",
			"Memória desta conversa, da mais antiga para a mais nova. Cada linha diz quem falou. Linhas com “msgs” resumem várias mensagens: use memoria_abrir com o #id para ver o que está embaixo, e memoria_buscar para procurar por data ou texto.",
			...lines,
			"</memoria>",
		].join("\n");
	}
	viewBytes(view: MemNode[]) {
		return byteLength(this.render(view));
	}
}
