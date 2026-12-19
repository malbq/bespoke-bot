// The memory extension: our summary in pi-durable's compaction, and the zoom tools.
import { CompactionTask, defineExtension, defineTool, hook, section } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { Compactor, Report } from "./compactor.ts";
import { itemsOf } from "./items.ts";
import { parseLocalTime } from "./text.ts";
import type { MemoryTree } from "./tree.ts";

export type MemoryOptions = {
	tree: MemoryTree;
	compactor: Compactor;
	/** The view stays at or below this many bytes: half the compaction trigger, measured in bytes with margin. */
	viewCapBytes: number;
	report: Report;
};

/** Adds the compacted entries to the tree, merges until the view fits, and renders it. Never throws. */
export async function updateMemory(options: MemoryOptions, conversation: string, entries: readonly Parameters<typeof itemsOf>[0][], now: number) {
	const { tree, compactor, viewCapBytes } = options;
	let fallbackTs = now;
	const items = entries.flatMap((entry) => {
		const out = itemsOf(entry, fallbackTs);
		if (out.length > 0) fallbackTs = out[out.length - 1].ts;
		return out;
	});
	const fresh = await tree.newItems(conversation, items);
	const long = fresh.filter((item) => compactor.verbatim(item) === undefined);
	const condensed = await compactor.lines(long);
	await tree.addLeaves(
		conversation,
		fresh.map((item) => ({ item, line: compactor.verbatim(item) ?? condensed[long.indexOf(item)] })),
	);

	let view = await tree.view(conversation);
	let guard = 10_000;
	while (tree.viewBytes(view) > viewCapBytes && guard-- > 0) {
		const pair = tree.pickPair(view);
		if (pair === undefined) {
			options.report(`memory: view of ${conversation} is over the cap and nothing can merge`);
			break;
		}
		const text = await compactor.merge(pair[0], pair[1]);
		await tree.merge(conversation, pair[0], pair[1], text);
		view = await tree.view(conversation);
	}
	return tree.render(view);
}

export function createMemoryExtension(options: MemoryOptions) {
	const { tree } = options;

	const open = defineTool({
		name: "memoria_abrir",
		description:
			"Abre um resumo da memória (#id) e mostra o que está embaixo dele: dois resumos menores ou, numa linha, a mensagem original inteira.",
		parameters: obj({ id: str({ description: "O id da linha, como 2.16 ou #2.16" }) }),
		execute: async (args, api) => {
			const node = await tree.node(String(api.conversationId), args.id.replace(/^#/, ""));
			if (node === undefined) return { output: [{ type: "text", text: `Não há linha ${args.id} nesta conversa.` }], isError: true };
			if (node.level === 0) return { output: [{ type: "text", text: `${tree.renderNode(node)}\n\nOriginal:\n${node.full_text ?? node.text}` }] };
			const children = await tree.children(String(api.conversationId), node);
			return { output: [{ type: "text", text: children.map((c) => tree.renderNode(c)).join("\n") }] };
		},
	});

	const search = defineTool({
		name: "memoria_buscar",
		description: "Procura mensagens antigas desta conversa por período e, se quiser, por um trecho de texto. Devolve as linhas originais.",
		parameters: obj({
			de: str({ description: "Início, data ou data e hora ISO 8601, como 2026-12-01 ou 2026-12-01T10:00" }),
			ate: opt(str({ description: "Fim, no mesmo formato; padrão: agora" })),
			texto: opt(str({ description: "Trecho que a mensagem contém" })),
			limite: opt(int({ minimum: 1, maximum: 100 })),
		}),
		execute: async (args, api) => {
			const from = parseLocalTime(args.de, tree.timeZone);
			const to = args.ate ? parseLocalTime(args.ate.length === 10 ? `${args.ate}T23:59:59` : args.ate, tree.timeZone) : api.now();
			if (Number.isNaN(from) || Number.isNaN(to)) return { output: [{ type: "text", text: "Data inválida; use ISO 8601." }], isError: true };
			const found = await tree.search(String(api.conversationId), from, to, args.texto, args.limite ?? 40);
			const text = found.length === 0 ? "Nada encontrado." : found.map((n) => `${tree.renderNode(n)}\n  ${n.full_text ?? ""}`).join("\n");
			return { output: [{ type: "text", text }] };
		},
	});

	return defineExtension({
		name: "memoria",
		tools: [open, search],
		sections: [
			section(
				"memoria",
				() =>
					"Quando a conversa fica longa, as mensagens antigas viram linhas e resumos no bloco <memoria>. Se precisar de um detalhe que só aparece resumido, use memoria_abrir ou memoria_buscar antes de responder; não invente.",
				{ tag: false },
			),
		],
		hooks: [
			hook(CompactionTask, {
				beforeCompact: async (compaction, api) => {
					try {
						const summary = await updateMemory(options, String(api.conversationId), compaction.entries, api.now());
						return { kind: "summary", summary };
					} catch (error) {
						// Leaving the hook would let pi-durable write its own summary over our view; decline instead.
						options.report("memory: compaction hook failed", error);
						return { kind: "decline" };
					}
				},
			}),
		],
	});
}
