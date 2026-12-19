// Turns transcript entries into memory items: one per thing someone said or did, always with its author.
import type { EntryRecord } from "@earendil-works/pi-durable";
import { BOT } from "../chatlog.ts";

export const CHAT_ENTRY = "chat.msg";
export type ChatEntryData = { author: string; text: string; ts: number; messageId: string; chat: string };

export type MemoryItem = {
	/** `<entryId>#<n>`: stable, so a repeated compaction does not add the same item twice. */
	key: string;
	entryId: string;
	ts: number;
	author: string;
	text: string;
};

type Block = { type: string; text?: string; name?: string; arguments?: unknown };
type Msg = { role: string; content: string | Block[]; timestamp?: number; toolName?: string; isError?: boolean };

const textOf = (content: Msg["content"]) =>
	typeof content === "string"
		? content
		: content
				.filter((b) => b.type === "text")
				.map((b) => b.text ?? "")
				.join("\n");

export function itemsOf(entry: EntryRecord, fallbackTs: number): MemoryItem[] {
	const items: MemoryItem[] = [];
	const push = (author: string, text: string, ts: number | undefined) => {
		text = text.trim();
		if (text === "") return;
		items.push({ key: `${entry.id}#${items.length}`, entryId: String(entry.id), ts: ts ?? fallbackTs, author, text });
	};
	const message = entry.model?.[0] as Msg | undefined;

	if (entry.kind === CHAT_ENTRY) {
		const data = entry.data as ChatEntryData;
		push(data.author, data.text, data.ts);
		return items;
	}
	switch (entry.kind) {
		case "pi.user":
			if (message) push("?", textOf(message.content), message.timestamp);
			break;
		case "pi.assistant":
			if (message && typeof message.content !== "string") {
				for (const block of message.content) {
					if (block.type === "text") push(BOT, block.text ?? "", message.timestamp);
					if (block.type === "toolCall") push(BOT, `→ ${block.name}(${JSON.stringify(block.arguments)})`, message.timestamp);
				}
			}
			break;
		case "pi.tool-result":
			if (message)
				push("ferramenta", `${message.toolName}${message.isError ? " (erro)" : ""}: ${textOf(message.content)}`, message.timestamp);
			break;
		// pi.compaction is our own view, pi.system the prompt, pi.reset a marker: none of them is a message.
	}
	return items;
}
