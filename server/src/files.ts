// The group's files: a folder on this machine (the Dropbox, BOT_FILES). The bot reads it with pi-durable's own `read`
// and `bash`, which start in that folder. They run with the service's rights, unconfined, as the project's owner
// chose (skill architecture).
import { defineExtension, section } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createBashTool, createReadTool } from "@earendil-works/pi-durable/tools";

/** Where the tools run: the files folder. */
export function filesEnv(root: string) {
	return new NodeExecutionEnv({ cwd: root });
}

/** The tools `read` and `bash`, and a prompt section that says where the files are. */
export function createFilesExtension(root: string) {
	return defineExtension({
		name: "files",
		sections: [
			section(
				"arquivos",
				() =>
					[
						`Os arquivos do grupo (o Dropbox) ficam em ${root}, a pasta atual das ferramentas.`,
						"Leia um arquivo ou uma imagem com read. Liste e procure com bash (ls, find, grep); para PDF, pdftotext arquivo.pdf -.",
						"Use só para ler. Lembre que todos no chat leem o que você responde.",
					].join("\n"),
				{ tag: false },
			),
		],
		tools: [createReadTool(), createBashTool()],
	});
}
