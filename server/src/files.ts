// The group's files: a folder on this machine (the Dropbox, BOT_FILES). The bot reads it with pi-durable's own `read`
// and `bash`. Both run in pi-env's daemon, started as the Linux user BOT_FILES_USER: what that user may not read (the
// bot's data, its token), the tools cannot read either.
import { defineExtension, section } from "@earendil-works/pi-durable";
import { createBashTool, createReadTool } from "@earendil-works/pi-durable/tools";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";

/** Where the tools run: the daemon, as `user` through sudo, or as this process's own user without one. */
export function filesEnv(root: string, user: string | undefined, log: (text: string) => void) {
	const daemon = localDaemon();
	const connection = new Connection({
		command: user === undefined ? [daemon] : ["sudo", "-n", "-u", user, daemon],
		onLog: log,
	});
	return { env: new RemoteExecutionEnv({ connection, id: "files", cwd: root }), close: () => connection.close() };
}

/** The tools `read` and `bash`, and a prompt section that says where the files are. */
export function createFilesExtension(root: string) {
	return defineExtension({
		name: "files",
		sections: [section("arquivos", () => `Os arquivos do grupo (o Dropbox) ficam em ${root}.`, { tag: false })],
		tools: [createReadTool(), createBashTool()],
	});
}
