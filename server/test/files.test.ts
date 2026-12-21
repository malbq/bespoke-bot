// The file tools against a temporary folder: what they show, and that nothing outside the folder is reachable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Files, READ_CHARS } from "../src/files.ts";

let dir: string;
let root: string;
let files: Files;
before(async () => {
	dir = await mkdtemp(join(tmpdir(), "bot-files-"));
	root = join(dir, "Dropbox");
	await mkdir(join(root, "Documentos", "Contratos"), { recursive: true });
	await mkdir(join(root, ".dropbox.cache"));
	await writeFile(join(root, ".dropbox.cache", "segredo.txt"), "cache");
	await writeFile(join(root, "Documentos", "Contratos", "Contrato Social.md"), "Sócios: Ana e Beto.");
	await writeFile(join(root, "Documentos", "receita de pão.txt"), "farinha, água, sal");
	await writeFile(join(root, "longo.txt"), "x".repeat(READ_CHARS + 5));
	await writeFile(join(root, "foto.jpg"), Buffer.from([0xff, 0xd8, 0, 0, 0x10]));
	await writeFile(join(dir, "fora.txt"), "fora da pasta");
	await symlink(join(dir, "fora.txt"), join(root, "atalho.txt"));
	await utimes(join(root, "longo.txt"), new Date("2026-12-20T12:00Z"), new Date("2026-12-20T12:00Z"));
	files = new Files(root, async () => -180);
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("files", () => {
	it("lists a folder, folders first, with dates on the asker's clock, hiding Dropbox's own entries", async () => {
		const top = await files.list();
		assert.match(top, /^\/:\nDocumentos\/\n/);
		assert.match(top, /longo\.txt · 20 KB · 2026-12-20T09:00-03:00/);
		assert.doesNotMatch(top, /dropbox/);
		assert.match(await files.list("Documentos/"), /Contratos\/\nreceita de pão\.txt/);
	});

	it("finds by every word of the name, ignoring case and accents", async () => {
		assert.equal(await files.search("contrato social"), "Documentos/Contratos/Contrato Social.md");
		assert.equal(await files.search("PAO receita"), "Documentos/receita de pão.txt");
		assert.equal(await files.search("segredo"), "Nada encontrado.");
	});

	it("reads text in pieces the model can continue", async () => {
		assert.match(await files.read("Documentos/Contratos/Contrato Social.md"), /^Sócios: Ana e Beto\.\n\n\(.*caracteres 0–19 de 19\)$/);
		const first = await files.read("/longo.txt");
		assert.match(first, new RegExp(`caracteres 0–${READ_CHARS} de ${READ_CHARS + 5}; para continuar, offset ${READ_CHARS}\\)$`));
		assert.match(await files.read("longo.txt", READ_CHARS), /^xxxxx\n\n/);
	});

	it("reads the text of a PDF", async () => {
		const pdf = join(root, "nota.pdf");
		execFileSync("python3", ["-I", "-c", PDF, pdf]);
		assert.match(await files.read("nota.pdf"), /Nota fiscal 42/);
	});

	it("reaches nothing outside the folder, and says why", async () => {
		for (const path of ["../fora.txt", "atalho.txt", "/../fora.txt", ".dropbox.cache/segredo.txt", "nada.txt"]) {
			await assert.rejects(files.read(path), /Não encontrei|fora da pasta/, path);
		}
		await assert.rejects(files.read("atalho.txt"), /fora da pasta de arquivos/);
		await assert.rejects(files.read("foto.jpg"), /não é texto nem PDF/);
		await assert.rejects(files.read("Documentos"), /é uma pasta/);
		await assert.rejects(files.list("longo.txt"), /é um arquivo/);
	});
});

/** Writes a one-page PDF with a line of text, without any library. */
const PDF = `
import sys
text = b"Nota fiscal 42"
stream = b"BT /F1 12 Tf 72 720 Td (" + text + b") Tj ET"
objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
  b"<< /Length %d >>\\nstream\\n" % len(stream) + stream + b"\\nendstream",
  b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
out = b"%PDF-1.4\\n"; offs = []
for i, o in enumerate(objs, 1):
  offs.append(len(out)); out += b"%d 0 obj\\n" % i + o + b"\\nendobj\\n"
x = len(out); out += b"xref\\n0 %d\\n0000000000 65535 f \\n" % (len(objs) + 1)
for o in offs: out += b"%010d 00000 n \\n" % o
out += b"trailer\\n<< /Size %d /Root 1 0 R >>\\nstartxref\\n%d\\n%%%%EOF\\n" % (len(objs) + 1, x)
open(sys.argv[1], "wb").write(out)
`;
