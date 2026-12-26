// The memory extension: our summary in pi-durable's compaction, and the zoom tools.
import { CompactionTask, defineExtension, defineTool, hook, LiveDoc, section } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { Obs } from "../obs.ts";
import { parseInstant } from "../time.ts";
import { COMPACTOR_THINKING, type Compactor, type CompactorRun, inParallel, type Report } from "./compactor.ts";
import { itemsOf } from "./items.ts";
import { byteLength, truncateBytes } from "./text.ts";
import { type MemNode, type MemoryTree, sourceLevel } from "./tree.ts";

/** Of each message a search finds: a search for a whole day must not fill the context with one long answer of a tool. */
const FOUND_BYTES = 1_000;

type MemoryOptions = {
	tree: MemoryTree;
	compactor: Compactor;
	/** The view stays at or below this many bytes: a third of the context, measured in bytes with margin. */
	viewCapBytes: number;
	report: Report;
	obs: Obs;
};

/** Adds the compacted entries to the tree, merges until the view fits, and renders it. Never throws. */
export async function updateMemory(
	options: Pick<MemoryOptions, "tree" | "compactor" | "viewCapBytes" | "report">,
	conversation: string,
	entries: readonly Parameters<typeof itemsOf>[0][],
	now: number,
	run: CompactorRun,
) {
	const { tree, compactor, viewCapBytes } = options;
	let fallbackTs = now;
	const items = entries.flatMap((entry) => {
		const out = itemsOf(entry, fallbackTs);
		fallbackTs = out.at(-1)?.ts ?? fallbackTs;
		return out;
	});
	const fresh = await tree.newItems(conversation, items);
	const long = fresh.filter((item) => compactor.verbatim(item) === undefined);
	const condensed = await compactor.lines(long, run);
	await tree.addLeaves(
		conversation,
		fresh.map((item) => ({ item, line: compactor.verbatim(item) ?? condensed[long.indexOf(item)] ?? "" })),
	);

	let view = await tree.view(conversation);
	let merges = 0;
	for (let plan = tree.plan(view, viewCapBytes); plan.length > 0; plan = tree.plan(view, viewCapBytes)) {
		// From the lowest up: by then the texts each one is written from exist.
		for (const group of Object.values(Object.groupBy(plan, sourceLevel))) {
			await inParallel(group ?? [], async (node) => {
				await tree.put(conversation, { ...node, text: await compactor.merge(await tree.sources(conversation, node), run) });
			});
		}
		merges += plan.length;
		view = await tree.view(conversation);
	}
	if (tree.viewBytes(view) > viewCapBytes) options.report(`memory: view of ${conversation} is over the cap and nothing can merge`);
	return { summary: tree.render(view), lines: fresh.length, condensed: long.length, merges, viewBytes: tree.viewBytes(view) };
}

export function createMemoryExtension(options: MemoryOptions) {
	const { tree } = options;
	// One compaction at a time: one that an answer waits for goes on from what the one in the background has written.
	let last: Promise<unknown> = Promise.resolve();
	const update = (...args: Parameters<typeof updateMemory>) => {
		const turn = last.then(() => updateMemory(...args));
		last = turn.catch(() => undefined);
		return turn;
	};

	/** A message as it was written, up to `max` bytes, with its author: not also the line, which mostly says the same. */
	const original = (n: MemNode, max = Number.POSITIVE_INFINITY) =>
		tree.renderNode({ ...n, text: `${JSON.parse(n.authors)[0]}: ${truncateBytes(n.full_text ?? n.text, max)}` });

	const open = defineTool({
		name: "memory_zoom",
		description:
			"Abre um resumo da memória (#id) e mostra os resumos menores e as linhas que estão embaixo dele. De uma linha, mostra a mensagem original inteira.",
		parameters: obj({ id: str({ description: "O id da linha, como 2.16 ou #2.16" }) }),
		execute: async (args, api) => {
			const node = await tree.node(String(api.conversationId), args.id.replace(/^#/, ""));
			if (node === undefined) return { output: [{ type: "text", text: `Não há linha ${args.id} nesta conversa.` }], isError: true };
			if (node.level === 0) return { output: [{ type: "text", text: original(node) }] };
			const children = await tree.children(String(api.conversationId), node);
			return { output: [{ type: "text", text: children.map((c) => tree.renderNode(c)).join("\n") }] };
		},
	});

	const search = defineTool({
		name: "memory_date",
		description: "Procura mensagens antigas desta conversa por período e, se quiser, por um trecho de texto. Devolve as linhas originais.",
		parameters: obj({
			from: str({
				description:
					"Início: data e hora com Z ou com o deslocamento de quem pediu. Um dia inteiro começa à meia-noite da pessoa, como 2026-12-01T00:00-03:00",
			}),
			to: opt(str({ description: "Fim, no mesmo formato; padrão: agora" })),
			query: opt(str({ description: "Trecho que a mensagem contém" })),
			limit: opt(int({ minimum: 1, maximum: 100 })),
		}),
		execute: async (args, api) => {
			const from = parseInstant(args.from);
			const to = args.to ? parseInstant(args.to) : api.now();
			if (Number.isNaN(from) || Number.isNaN(to))
				return {
					output: [{ type: "text", text: "Data inválida; use data e hora com Z ou deslocamento, como 2026-12-01T00:00-03:00." }],
					isError: true,
				};
			const found = await tree.search(String(api.conversationId), from, to, args.query, args.limit ?? 40);
			if (found.length === 0) return { output: [{ type: "text", text: "Nada encontrado." }] };
			const cut = found.some((n) => byteLength(n.full_text ?? "") > FOUND_BYTES);
			const lines = found.map((n) => original(n, FOUND_BYTES));
			if (cut) lines.push("(as mensagens que terminam em … continuam: memory_zoom com o #id mostra a mensagem inteira)");
			return { output: [{ type: "text", text: lines.join("\n") }] };
		},
	});

	return defineExtension({
		name: "memoria",
		tools: [open, search],
		sections: [
			section(
				"memoria",
				() =>
					"Quando a conversa fica longa, as mensagens antigas viram linhas e resumos no bloco <memoria>. Se precisar de um detalhe que só aparece resumido, use memory_zoom ou memory_date antes de responder; não invente.",
				{ tag: false },
			),
		],
		hooks: [
			hook(CompactionTask, {
				beforeCompact: async (compaction, api, ctx) => {
					const conversation = String(api.conversationId);
					const ts = Date.now();
					let result: Awaited<ReturnType<typeof updateMemory>> | undefined;
					let before = { blocking: false, context_tokens: null as number | null, view_bytes_before: 0 };
					const run: CompactorRun = {
						fallbacks: 0,
						onRequest: (purpose, message) => options.obs.request(purpose, message, COMPACTOR_THINKING),
					};
					try {
						const view = await tree.view(conversation);
						const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
						before = {
							blocking: live?.compactions?.some((c) => c.taskId === api.taskId && c.blocking) ?? false,
							context_tokens: await options.obs.contextTokens(),
							// No memory yet is 0, not the size of the block's frame.
							view_bytes_before: view.length === 0 ? 0 : tree.viewBytes(view),
						};
						result = await update(options, conversation, compaction.entries, api.now(), run);
						return { kind: "summary", summary: result.summary };
					} catch (error) {
						// Leaving the hook would let pi-durable write its own summary over our view; decline instead.
						options.report("memory: compaction hook failed", error);
						return { kind: "decline" };
					} finally {
						await options.obs.compaction({
							ts,
							...before,
							reason: compaction.reason,
							outcome: result ? "summary" : "failed",
							duration_ms: Date.now() - ts,
							entries: compaction.entries.length,
							lines: result?.lines ?? 0,
							condensed: result?.condensed ?? 0,
							merges: result?.merges ?? 0,
							fallbacks: run.fallbacks,
							view_bytes_after: result?.viewBytes ?? before.view_bytes_before,
							view_cap_bytes: options.viewCapBytes,
						});
					}
				},
			}),
		],
	});
}
