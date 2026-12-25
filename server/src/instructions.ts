// The group's instructions to the bot: one plain text, like an AGENTS.md, shown in the system prompt of every request.
// People edit it in the app, and the bot edits it when someone asks in the chat ("always remember this"). It lives
// outside the conversation and its memory, so it never fades into a summary.
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { BOT } from "./chatlog.ts";
import type { Db } from "./db.ts";

/** The text is in every request, so it stays short. */
export const INSTRUCTIONS_CHARS = 8_000;

/** One version of the text. `person` wrote it, or the bot. */
export type InstructionsVersion = { version: number; text: string; person: string; ts: number };

/** Asks the model; the answer's text, or undefined when the request failed. */
type Ask = (prompt: string) => Promise<string | undefined>;

export class Instructions {
	readonly #db: Db;
	readonly #ask: Ask | undefined;
	readonly #listeners = new Set<(current: InstructionsVersion) => void>();

	/** Without `ask`, an edit made from an old version is refused instead of merged. */
	constructor(db: Db, ask?: Ask) {
		this.#db = db;
		this.#ask = ask;
	}

	/** The version in force; undefined when nobody ever wrote one. */
	current() {
		return this.#db.get<InstructionsVersion>("SELECT id AS version, text, person, ts FROM chat_instructions ORDER BY id DESC LIMIT 1");
	}

	/**
	 * Saves what `change` makes of the text in force (version 0, empty, before the first), from the bot's next request
	 * on; nobody else writes in between. When it returns undefined nothing changes. Earlier versions stay in the table.
	 */
	async edit(person: string, ts: number, change: (now: { version: number; text: string }) => string | undefined): Promise<boolean> {
		const saved = await this.#db.transaction(async (tx) => {
			const sql = "SELECT id AS version, text FROM chat_instructions ORDER BY id DESC LIMIT 1";
			const text = change((await tx.get<{ version: number; text: string }>(sql)) ?? { version: 0, text: "" })?.trim();
			if (text === undefined) return undefined;
			return tx.get<InstructionsVersion>(
				"INSERT INTO chat_instructions (text, person, ts) VALUES (?, ?, ?) RETURNING id AS version, text, person, ts",
				text,
				person,
				ts,
			);
		});
		if (saved === undefined) return false;
		for (const listener of this.#listeners) listener(saved);
		return true;
	}

	/**
	 * A person's text, edited from `version`. If someone saved another version meanwhile, the model joins the two
	 * edits and the result is saved as the bot's. `conflict` when it could not.
	 */
	async editFrom(person: string, ts: number, version: number, text: string): Promise<"saved" | "merged" | "conflict"> {
		// The app sends an edit again when the connection dropped before the answer.
		if ((await this.current())?.text === text.trim()) return "saved";
		if (await this.edit(person, ts, (now) => (now.version === version ? text : undefined))) return "saved";
		const base =
			version === 0 ? "" : (await this.#db.get<{ text: string }>("SELECT text FROM chat_instructions WHERE id = ?", version))?.text;
		if (this.#ask === undefined || base === undefined) return "conflict";
		// Another edit can land while the model works: then it joins again, from the newer one.
		for (let attempt = 0; attempt < 3; attempt++) {
			const saved = await this.current();
			if (saved === undefined) return "conflict";
			const merged = (await this.#ask(mergePrompt(base, saved.text, text.trim())))?.trim();
			// Nothing back is a failure of the model too: it would clear what both wrote.
			if (!merged || merged.length > INSTRUCTIONS_CHARS) return "conflict";
			if (await this.edit(BOT, Date.now(), (now) => (now.version === saved.version ? merged : undefined))) return "merged";
		}
		return "conflict";
	}

	/** Listeners hear every new version. */
	onChange(listener: (current: InstructionsVersion) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
}

function mergePrompt(base: string, saved: string, late: string) {
	const block = (tag: string, text: string) => `<${tag}>\n${text}\n</${tag}>`;
	return [
		"Duas pessoas editaram ao mesmo tempo as instruções de um grupo para um assistente, as duas a partir do mesmo texto.",
		"Junte as duas edições num texto só: mantenha o que cada uma mudou em relação ao texto de partida. Quando as duas mudarem a mesma coisa de jeitos diferentes, fique com a que chegou por último.",
		`Responda só com o texto final, sem comentários, com no máximo ${INSTRUCTIONS_CHARS} caracteres.`,
		"",
		block("partida", base),
		block("salva_primeiro", saved),
		block("chegou_por_ultimo", late),
	].join("\n");
}

/** `text` with its only `old` replaced, or with `new` in a line at the end when there is no `old`; or what is wrong. */
export function applyEdit(text: string, edit: { old?: string; new: string }): { text: string } | { problem: string } {
	let result: string;
	if (edit.old) {
		const at = text.indexOf(edit.old);
		if (at < 0) return { problem: "Esse trecho não está nas instruções. Copie-o exatamente como aparece nelas." };
		if (text.indexOf(edit.old, at + 1) >= 0)
			return { problem: "Esse trecho aparece mais de uma vez. Passe um trecho maior, que seja único." };
		const before = text.slice(0, at);
		let after = text.slice(at + edit.old.length);
		// A line that goes away takes its line break with it.
		if (edit.new === "" && (before === "" || before.endsWith("\n")) && after.startsWith("\n")) after = after.slice(1);
		result = before + edit.new + after;
	} else {
		if (edit.new.trim() === "") return { problem: "Falta o texto a acrescentar." };
		result = text === "" ? edit.new : `${text}\n${edit.new}`;
	}
	result = result.trim();
	if (result.length > INSTRUCTIONS_CHARS) {
		return { problem: `As instruções passariam de ${INSTRUCTIONS_CHARS} caracteres. Pergunte às pessoas o que encurtar ou tirar.` };
	}
	return { text: result };
}

export function createInstructionsExtension(instructions: Instructions) {
	const edit = defineTool({
		name: "instructions_edit",
		description:
			"Edita as instruções do grupo, o texto que você recebe em toda resposta e que as pessoas também editam no app. Use só quando alguém pedir para você lembrar de algo sempre, mudar como se comporta, ou esquecer algo que está lá. O resto da conversa já fica na memória. Mude só o que foi pedido e mantenha o resto do texto. Para esquecer algo, apague o trecho, sem escrever nada no lugar.",
		parameters: obj({
			old: opt(str({ description: "O trecho a trocar, copiado exatamente das instruções. Sem ele, o texto novo entra no fim" })),
			new: str({
				description:
					'O texto novo, curto e com o nome da pessoa quando for sobre alguém: "Ana é alérgica a amendoim". Vazio apaga o trecho',
			}),
		}),
		execute: async (args, api) => {
			let problem: string | undefined;
			await instructions.edit(BOT, api.now(), (now) => {
				const result = applyEdit(now.text, args);
				if ("text" in result) return result.text;
				problem = result.problem;
				return undefined;
			});
			return { output: [{ type: "text", text: problem ?? "Instruções atualizadas." }], isError: problem !== undefined };
		},
	});

	return defineExtension({
		name: "instructions",
		tools: [edit],
		sections: [
			section("instrucoes", async () => {
				const current = await instructions.current();
				return current?.text ? `Instruções que o grupo escreveu para você. Siga-as em toda resposta.\n\n${current.text}` : undefined;
			}),
		],
	});
}
