// The bot's files: a folder on this machine, read only. In production it is the Dropbox folder that the official
// client keeps in sync (BOT_FILES); the service reads it through the folder's group. Paths are relative to the folder,
// and nothing outside it is reachable, links included. Dropbox's own entries (`.dropbox*`) stay hidden.
import { execFile } from "node:child_process";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { formatTime } from "./time.ts";

/** Characters one `file_read` returns; the model asks for the rest with `offset`. */
export const READ_CHARS = 20_000;
const SEARCH_LIMIT = 50;
/** A text file larger than this is not read: it would not fit the context anyway. */
const TEXT_MAX_BYTES = 10 * 1024 * 1024;
const run = promisify(execFile);

/** A request the folder cannot answer; its message goes to the model as is. */
class FileError extends Error {}

const hidden = (name: string) => name.startsWith(".dropbox");
const words = (text: string) =>
	text
		.normalize("NFD")
		.replace(/\p{Diacritic}/gu, "")
		.toLowerCase()
		.split(/[\s/\\_.-]+/)
		.filter(Boolean);

export class Files {
	readonly #root: string;
	readonly #offset: () => Promise<number | null>;

	/** `offset` gives the clock of whoever asked, in minutes, for the files' dates. */
	constructor(root: string, offset: () => Promise<number | null> = async () => null) {
		this.#root = root;
		this.#offset = offset;
	}

	/** The absolute path of `path` inside the folder, after links; refuses anything outside it or hidden. */
	async #resolve(path: string): Promise<string> {
		const root = await realpath(this.#root);
		const clean = path.trim().replace(/^\/+/, "");
		if (clean.split(/[/\\]/).some(hidden)) throw new FileError(`Não encontrei ${path}.`);
		const full = await realpath(resolve(root, clean)).catch(() => {
			throw new FileError(`Não encontrei ${path}. Procure o nome certo com file_search ou file_list.`);
		});
		if (full !== root && !full.startsWith(root + sep)) throw new FileError(`${path} fica fora da pasta de arquivos.`);
		return full;
	}

	/** One folder: subfolders first, then files with size and date. */
	async list(path = ""): Promise<string> {
		const full = await this.#resolve(path);
		if (!(await stat(full)).isDirectory()) throw new FileError(`${path} é um arquivo; leia com file_read.`);
		const offset = await this.#offset();
		const entries = (await readdir(full, { withFileTypes: true })).filter((e) => !hidden(e.name));
		const lines: string[] = [];
		for (const e of entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) lines.push(`${e.name}/`);
		for (const e of entries.filter((e) => !e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
			const s = await stat(join(full, e.name)).catch(() => undefined);
			if (s?.isFile()) lines.push(`${e.name} · ${size(s.size)} · ${formatTime(s.mtimeMs, offset)}`);
		}
		const where = relative(await realpath(this.#root), full) || "/";
		return lines.length === 0 ? `${where}: pasta vazia.` : `${where}:\n${lines.join("\n")}`;
	}

	/** Files and folders whose path has every word of `query`, ignoring case and accents. */
	async search(query: string): Promise<string> {
		const wanted = words(query);
		if (wanted.length === 0) throw new FileError("Diga o que procurar no nome.");
		const root = await realpath(this.#root);
		const found: string[] = [];
		let total = 0;
		const walk = async (dir: string) => {
			for (const e of await readdir(dir, { withFileTypes: true })) {
				if (hidden(e.name)) continue;
				const path = relative(root, join(dir, e.name));
				const have = words(path).join(" ");
				if (wanted.every((w) => have.includes(w))) {
					total++;
					if (found.length < SEARCH_LIMIT) found.push(e.isDirectory() ? `${path}/` : path);
				}
				if (e.isDirectory()) await walk(join(dir, e.name));
			}
		};
		await walk(root);
		if (total === 0) return "Nada encontrado.";
		const more = total > found.length ? `\n(mais ${total - found.length}; refine a busca)` : "";
		return `${found.join("\n")}${more}`;
	}

	/** The text of a file from `offset`, at most READ_CHARS characters: plain text, or the text of a PDF. */
	async read(path: string, offset = 0): Promise<string> {
		const full = await this.#resolve(path);
		const s = await stat(full);
		if (s.isDirectory()) throw new FileError(`${path} é uma pasta; veja com file_list.`);
		const text = full.toLowerCase().endsWith(".pdf") ? await pdfText(full) : await plainText(full, s.size, path);
		if (text.trim() === "") return `${path} não tem texto que eu consiga ler (talvez seja só imagem).`;
		const start = Math.min(Math.max(0, offset), text.length);
		const end = Math.min(start + READ_CHARS, text.length);
		const rest = end < text.length ? `; para continuar, offset ${end}` : "";
		return `${text.slice(start, end)}\n\n(${path}: caracteres ${start}–${end} de ${text.length}${rest})`;
	}
}

async function pdfText(full: string): Promise<string> {
	const { stdout } = await run("pdftotext", ["-enc", "UTF-8", "-layout", full, "-"], {
		maxBuffer: 64 * 1024 * 1024,
		timeout: 30_000,
	}).catch((error) => {
		throw new FileError(`Não consegui ler o PDF: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
	});
	return stdout;
}

async function plainText(full: string, bytes: number, path: string): Promise<string> {
	const notText = new FileError(`${path} não é texto nem PDF; ainda não leio esse formato.`);
	if (bytes > TEXT_MAX_BYTES) throw new FileError(`${path} tem ${size(bytes)}, grande demais para ler.`);
	const file = await open(full, "r");
	try {
		const buffer = await file.readFile();
		if (buffer.subarray(0, 8192).includes(0)) throw notText;
		return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch (error) {
		throw error instanceof FileError ? error : notText;
	} finally {
		await file.close();
	}
}

function size(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The tools `file_list`, `file_search` and `file_read`, all read only. */
export function createFilesExtension(files: Files) {
	const answer = async (work: () => Promise<string>) => {
		try {
			return { output: [{ type: "text" as const, text: await work() }] };
		} catch (error) {
			if (!(error instanceof FileError)) throw error;
			return { output: [{ type: "text" as const, text: error.message }], isError: true };
		}
	};
	const path = (what: string) => str({ description: `${what}, relativo à pasta de arquivos, como Documentos/contrato.pdf` });
	return defineExtension({
		name: "files",
		tools: [
			defineTool({
				name: "file_list",
				description: "Mostra o que há numa pasta dos arquivos do grupo (o Dropbox), com tamanho e data de cada arquivo.",
				parameters: obj({ path: opt(path("A pasta; vazio é a pasta principal")) }),
				replay: "safe",
				execute: (args) => answer(() => files.list(args.path)),
			}),
			defineTool({
				name: "file_search",
				description:
					"Procura arquivos e pastas do grupo (o Dropbox) pelo nome. Ignora maiúsculas e acentos; todas as palavras precisam aparecer no caminho.",
				parameters: obj({ query: str({ description: "Palavras do nome, como contrato social" }) }),
				replay: "safe",
				execute: (args) => answer(() => files.search(args.query)),
			}),
			defineTool({
				name: "file_read",
				description: `Lê um arquivo do grupo (o Dropbox): texto ou PDF, ${READ_CHARS} caracteres por vez. Lembre que todos no chat leem o que você responde.`,
				parameters: obj({
					path: path("O arquivo"),
					offset: opt(int({ minimum: 0, description: "De onde continuar, como a leitura anterior indicou" })),
				}),
				replay: "safe",
				execute: (args) => answer(() => files.read(args.path, args.offset)),
			}),
		],
	});
}
