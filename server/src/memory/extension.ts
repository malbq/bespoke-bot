// The memory extension: our summary in pi-durable's compaction, and the zoom tools.
import { CompactionTask, defineExtension, defineTool, hook, LiveDoc, section } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { Obs } from "../obs.ts";
import { parseInstant } from "../time.ts";
import type { Compactor, CompactorRun, Report } from "./compactor.ts";
import { itemsOf } from "./items.ts";
import type { MemoryTree } from "./tree.ts";

type MemoryOptions = {
	tree: MemoryTree;
	compactor: Compactor;
	/** The view stays at or below this many bytes: half the compaction trigger, measured in bytes with margin. */
	viewCapBytes: number;
	report: Report;
	obs: Obs;
	/** The chat a conversation belongs to, as the measurements name it. */
	chatOf: (conversation: string) => Promise<string>;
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
		if (out.length > 0) fallbackTs = out[out.length - 1].ts;
		return out;
	});
	const fresh = await tree.newItems(conversation, items);
	const long = fresh.filter((item) => compactor.verbatim(item) === undefined);
	const condensed = await compactor.lines(long, run);
	await tree.addLeaves(
		conversation,
		fresh.map((item) => ({ item, line: compactor.verbatim(item) ?? condensed[long.indexOf(item)] })),
	);

	let view = await tree.view(conversation);
	let merges = 0;
	let guard = 10_000;
	while (tree.viewBytes(view) > viewCapBytes && guard-- > 0) {
		const pair = tree.pickPair(view);
		if (pair === undefined) {
			options.report(`memory: view of ${conversation} is over the cap and nothing can merge`);
			break;
		}
		const text = await compactor.merge(pair[0], pair[1], run);
		if (await tree.merge(conversation, pair[0], pair[1], text)) merges++;
		view = await tree.view(conversation);
	}
	return { summary: tree.render(view), lines: fresh.length, condensed: long.length, merges, viewBytes: tree.viewBytes(view) };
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
			if (node.level === 0)
				return { output: [{ type: "text", text: `${tree.renderNode(node)}\n\nOriginal:\n${node.full_text ?? node.text}` }] };
			const children = await tree.children(String(api.conversationId), node);
			return { output: [{ type: "text", text: children.map((c) => tree.renderNode(c)).join("\n") }] };
		},
	});

	const search = defineTool({
		name: "memoria_buscar",
		description: "Procura mensagens antigas desta conversa por período e, se quiser, por um trecho de texto. Devolve as linhas originais.",
		parameters: obj({
			de: str({
				description:
					"Início: data e hora com Z ou com o deslocamento de quem pediu. Um dia inteiro começa à meia-noite da pessoa, como 2026-12-01T00:00-03:00",
			}),
			ate: opt(str({ description: "Fim, no mesmo formato; padrão: agora" })),
			texto: opt(str({ description: "Trecho que a mensagem contém" })),
			limite: opt(int({ minimum: 1, maximum: 100 })),
		}),
		execute: async (args, api) => {
			const from = parseInstant(args.de);
			const to = args.ate ? parseInstant(args.ate) : api.now();
			if (Number.isNaN(from) || Number.isNaN(to))
				return {
					output: [{ type: "text", text: "Data inválida; use data e hora com Z ou deslocamento, como 2026-12-01T00:00-03:00." }],
					isError: true,
				};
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
				beforeCompact: async (compaction, api, ctx) => {
					const conversation = String(api.conversationId);
					const ts = Date.now();
					let result: Awaited<ReturnType<typeof updateMemory>> | undefined;
					let before = { chat: conversation, blocking: false, context_tokens: null as number | null, view_bytes_before: 0 };
					const run: CompactorRun = {
						fallbacks: 0,
						onRequest: (purpose, message) => options.obs.request(before.chat, purpose, message, undefined),
					};
					try {
						const chat = await options.chatOf(conversation);
						const view = await tree.view(conversation);
						const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
						before = {
							chat,
							blocking: live?.compactions?.some((c) => c.taskId === api.taskId && c.blocking) ?? false,
							context_tokens: await options.obs.contextTokens(chat),
							// No memory yet is 0, not the size of the block's frame.
							view_bytes_before: view.length === 0 ? 0 : tree.viewBytes(view),
						};
						result = await updateMemory(options, conversation, compaction.entries, api.now(), run);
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
