// The compactor: a cheaper model writes the lines that do not fit and the merged summaries.
// It never throws: without a model, or when the model fails, it falls back to cutting text, so a compaction always
// gets our view and never pi-durable's default summary.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { formatRange, formatTime } from "../time.ts";
import type { MemoryItem } from "./items.ts";
import { byteLength, truncateBytes } from "./text.ts";
import { LINE_BYTES, type MemNode } from "./tree.ts";

type CompactorModel = { provider: string; modelId: string };
export type Report = (message: string, error?: unknown) => void;
/** One compaction's use of the compactor: what to measure, and how many texts had to be cut instead. */
export type CompactorRun = { onRequest: (purpose: "lines" | "merge", message: AssistantMessage) => Promise<void>; fallbacks: number };

/** Without reasoning the summaries narrate the chat and lose its conclusions. */
export const COMPACTOR_THINKING = "medium";

const LINE_RULES = `Você resume mensagens de um chat em grupo com um bot, para a memória do bot.
Regras:
- Cada resumo diz sempre quem falou, pelo nome. Nunca troque o autor e nunca junte duas pessoas num “nós”: “Ana prefere X” não vira “preferimos X”.
- Preserve, nesta ordem: as palavras de cada pessoa (pedidos, decisões, datas, preferências); efeitos que duram e falhas (lembrete marcado, compra feita, algo que deu errado); o que foi descoberto e o que ficou em aberto; por último, os passos de ferramenta.
- Copie exatos os valores, as datas e os nomes que ainda importam, e diga o motivo de cada decisão. Se não couber tudo, fique com as decisões e os fatos que continuam valendo e deixe de fora as etapas da conversa.
- Não invente nada. Escreva em português, sem floreio.`;

export class Compactor {
	readonly #models: Models;
	readonly #model: CompactorModel | undefined;
	readonly #report: Report;
	constructor(models: Models, model: CompactorModel | undefined, report: Report) {
		this.#models = models;
		this.#model = model;
		this.#report = report;
	}

	/** The line of an item: verbatim when it fits, so a short message never passes through a model. */
	verbatim(item: MemoryItem): string | undefined {
		const line = `${item.author}: ${item.text.replace(/\s+/g, " ")}`;
		return byteLength(line) <= LINE_BYTES ? line : undefined;
	}

	/** Lines for items too long to keep verbatim, condensed by the model, in the same order. */
	async lines(items: MemoryItem[], run: CompactorRun): Promise<string[]> {
		const cut = (item: MemoryItem) => truncateBytes(`${item.author}: ${item.text.replace(/\s+/g, " ")}`, LINE_BYTES);
		const fallback = items.map(cut);
		if (items.length === 0) return [];
		const input = items.map((item, i) => ({
			i,
			autor: item.author,
			quando: formatTime(item.ts),
			texto: truncateBytes(item.text, 24_000),
		}));
		const answer = await this.#ask(
			`${LINE_RULES}\n\nResuma cada mensagem abaixo numa linha de até 400 caracteres que começa com o nome do autor e dois-pontos. Responda só com um array JSON de objetos {"i": número, "linha": texto}, um por mensagem.\n\n${JSON.stringify(input)}`,
			"lines",
			run,
		);
		if (answer === undefined) {
			run.fallbacks += items.length;
			return fallback;
		}
		try {
			const parsed = JSON.parse(answer.slice(answer.indexOf("["), answer.lastIndexOf("]") + 1)) as { i: number; linha: string }[];
			return items.map((item, i) => {
				const line = parsed.find((p) => p.i === i)?.linha?.trim();
				// The author must lead the line; a summary that lost it keeps the truncated original instead.
				if (line?.startsWith(`${item.author}:`)) return truncateBytes(line, LINE_BYTES);
				run.fallbacks++;
				return cut(item);
			});
		} catch {
			// The parse error quotes the answer, which holds what people said: it stays out of the log.
			this.#report("compactor: lines answer was not JSON");
			run.fallbacks += items.length;
			return fallback;
		}
	}

	/** One summary of two sibling nodes, written from their `sources` (see `MemoryTree.sources`), not from their texts. */
	async merge(a: MemNode, b: MemNode, sources: MemNode[], run: CompactorRun): Promise<string> {
		const fallback = truncateBytes(`${truncateBytes(a.text, LINE_BYTES / 2 - 2)} | ${b.text}`, LINE_BYTES);
		const part = (n: MemNode) => `[${formatRange(n.first_ts, n.last_ts)}] ${n.text}`;
		const answer = await this.#ask(
			`${LINE_RULES}\n\nJunte os trechos seguidos abaixo num só resumo de até 450 caracteres, em ordem cronológica, mantendo o nome de quem disse cada coisa. Responda só com o resumo.\n\n${sources.map((n, i) => `${i + 1}) ${part(n)}`).join("\n")}`,
			"merge",
			run,
		);
		const text = answer?.trim();
		if (text) return truncateBytes(text.replace(/\s+/g, " "), LINE_BYTES);
		run.fallbacks++;
		return fallback;
	}

	async #ask(prompt: string, purpose: "lines" | "merge", run: CompactorRun): Promise<string | undefined> {
		if (this.#model === undefined) return undefined;
		const model = this.#models.getModel(this.#model.provider, this.#model.modelId);
		if (model === undefined) {
			this.#report(`compactor: unknown model ${this.#model.provider}/${this.#model.modelId}`);
			return undefined;
		}
		try {
			const message = await this.#models.completeSimple(
				model,
				{
					messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
				},
				{ reasoning: COMPACTOR_THINKING },
			);
			await run.onRequest(purpose, message);
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				this.#report(`compactor: ${message.stopReason} ${message.errorMessage ?? ""}`);
				return undefined;
			}
			return message.content
				.filter((b) => b.type === "text")
				.map((b) => (b as { text: string }).text)
				.join("");
		} catch (error) {
			this.#report("compactor: request failed", error);
			return undefined;
		}
	}
}
