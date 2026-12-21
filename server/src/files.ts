// The group's files: a folder on this machine (the Dropbox, BOT_FILES). The bot reads and organizes it with
// pi-durable's own `read` and `bash`. Both run in pi-env's daemon, started as the Linux user BOT_FILES_USER: what that
// user may not read (the bot's data, its token), the tools cannot read either.
import { join } from "node:path";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { createBashTool, createReadTool } from "@earendil-works/pi-durable/tools";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";

/** What people send in the chat lands here, until someone asks the bot to put it in its place. */
const INBOX = ".bot-inbox";

/**
 * Where the tools run: the daemon, as `user` through sudo, or as this process's own user without one. What it writes
 * stays readable and writable by the group, so the Dropbox client syncs it and moves it.
 */
export function filesEnv(root: string, user: string | undefined, log: (text: string) => void) {
	const daemon = localDaemon();
	// pi-env appends its own arguments (`serve --token …`): "$@" hands them on.
	const shared = ["sh", "-c", 'umask 007 && exec "$0" "$@"', daemon];
	const connection = new Connection({
		command: user === undefined ? [daemon] : ["sudo", "-n", "-u", user, ...shared],
		onLog: log,
	});
	return { env: new RemoteExecutionEnv({ connection, id: "files", cwd: root }), close: () => connection.close() };
}

/** The tools `read` and `bash`, and a prompt section that says where the files are. */
export function createFilesExtension(root: string) {
	const text = `Os arquivos do grupo (o Dropbox) ficam em ${root}. Os que as pessoas mandam no chat ficam em ${join(root, INBOX)}.`;
	return defineExtension({
		name: "files",
		sections: [section("arquivos", () => text, { tag: false })],
		tools: [createReadTool(), createBashTool()],
	});
}
