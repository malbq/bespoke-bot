// What people tell the bot to always follow, shown in the system prompt of every request, outside the conversation and
// its memory, so it never fades into a summary. Two kinds: the group's instructions, one text edited in the app, and
// notes, which the bot writes when someone asks it in the chat to always remember something.
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { Db } from "./db.ts";

export const INSTRUCTIONS_CHARS = 8_000;
/** Notes are in every request, so they are few and short; a full list asks people what to let go. */
export const MAX_NOTES = 100;
const NOTE_CHARS = 500;

export type Instructions = { text: string; person: string; ts: number };
type Note = { id: number; text: string };

export class Guidance {
	readonly #db: Db;
	readonly #listeners = new Set<(instructions: Instructions) => void>();

	constructor(db: Db) {
		this.#db = db;
	}

	/** The current text; undefined when nobody ever wrote one. */
	instructions() {
		return this.#db.get<Instructions>("SELECT text, person, ts FROM chat_instructions ORDER BY id DESC LIMIT 1");
	}

	/** Replaces the text, from the bot's next request on. Earlier versions stay in the table. */
	async setInstructions(instructions: Instructions) {
		const { text, person, ts } = instructions;
		await this.#db.run("INSERT INTO chat_instructions (text, person, ts) VALUES (?, ?, ?)", text, person, ts);
		for (const listener of this.#listeners) listener(instructions);
	}

	/** Listeners hear every new version of the instructions. */
	onInstructions(listener: (instructions: Instructions) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	notes() {
		return this.#db.all<Note>("SELECT id, text FROM chat_notes ORDER BY id");
	}

	/** Writes a note, or rewrites the note `id`. Undefined when there is no such note, or no room for a new one. */
	async saveNote(text: string, now: number, id?: number): Promise<number | undefined> {
		return this.#db.transaction(async (tx) => {
			// The same text twice is one note: a call repeated after a crash changes nothing.
			const same = await tx.get<Note>("SELECT id FROM chat_notes WHERE text = ?", text);
			if (same !== undefined) return same.id;
			if (id !== undefined) {
				const changed = await tx.get<Note>("UPDATE chat_notes SET text = ?, ts = ? WHERE id = ? RETURNING id", text, now, id);
				return changed?.id;
			}
			const count = await tx.get<{ n: number }>("SELECT COUNT(*) AS n FROM chat_notes");
			if ((count?.n ?? 0) >= MAX_NOTES) return undefined;
			return (await tx.get<Note>("INSERT INTO chat_notes (text, ts) VALUES (?, ?) RETURNING id", text, now))?.id;
		});
	}

	async deleteNote(id: number) {
		return (await this.#db.runCounted("DELETE FROM chat_notes WHERE id = ?", id)) > 0;
	}
}

export function createGuidanceExtension(guidance: Guidance) {
	const text = (t: string, isError = false) => ({ output: [{ type: "text" as const, text: t }], isError });

	const save = defineTool({
		name: "nota_guardar",
		description:
			"Guarda uma nota permanente: você a vê em toda resposta, para sempre. Use só quando alguém pedir para lembrar de algo sempre, ou disser que algo é importante para daqui em diante (o nome da pessoa, uma preferência, uma regra). O resto da conversa já fica na memória. Para corrigir uma nota, passe o id dela.",
		parameters: obj({
			texto: str({
				description: `A nota, curta e completa, com o nome da pessoa: "Ana é alérgica a amendoim". Até ${NOTE_CHARS} caracteres`,
			}),
			id: opt(int({ description: "O id da nota a reescrever; sem ele, é uma nota nova" })),
		}),
		replay: "safe",
		execute: async (args, api) => {
			const note = args.texto.replace(/\s+/g, " ").trim();
			if (note === "" || note.length > NOTE_CHARS) return text(`A nota precisa ter de 1 a ${NOTE_CHARS} caracteres.`, true);
			const id = await guidance.saveNote(note, api.now(), args.id);
			if (id !== undefined) return text(`Nota #${id} guardada.`);
			return args.id === undefined
				? text(`Já há ${MAX_NOTES} notas, o máximo. Junte ou apague alguma, perguntando às pessoas qual.`, true)
				: text(`Não há nota #${args.id}.`, true);
		},
	});

	const remove = defineTool({
		name: "nota_apagar",
		description: "Apaga uma nota permanente, quando alguém pedir para esquecê-la ou ela deixar de valer.",
		parameters: obj({ id: int({ description: "O id da nota, como aparece na lista de notas" }) }),
		execute: async (args) =>
			(await guidance.deleteNote(args.id)) ? text(`Nota #${args.id} apagada.`) : text(`Não há nota #${args.id}.`, true),
	});

	return defineExtension({
		name: "orientacoes",
		tools: [save, remove],
		sections: [
			section("instrucoes", async () => {
				const current = await guidance.instructions();
				return current?.text ? `Instruções que o grupo escreveu para você. Siga-as em toda resposta.\n\n${current.text}` : undefined;
			}),
			section("notas", async () => {
				const notes = await guidance.notes();
				if (notes.length === 0) return undefined;
				return ["O que as pessoas pediram para você lembrar sempre:", ...notes.map((n) => `#${n.id} ${n.text}`)].join("\n");
			}),
		],
	});
}
