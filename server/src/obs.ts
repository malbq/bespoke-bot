// What we measure about the bot, in the obs_ tables of its own database: every model request, compaction, tool call
// and answer, and notable events. Numbers and ids only, never what people wrote; the
// transcript has that. A failed write is reported and forgotten: measuring must not break an answer.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Db } from "./db.ts";

/** `answer`: the bot's answers; `lines` and `merge`: the compactor's; `instructions`: joining two edits of them. */
type Purpose = "answer" | "lines" | "merge" | "instructions";

/** `off`: the device has nowhere to send to: notifications off, or an app that is gone. */
export type PushOutcome = "sent" | "off" | "failed";

type CompactionRow = {
	ts: number;
	reason: string;
	/** A generation waited for it. */
	blocking: boolean;
	outcome: "summary" | "failed";
	duration_ms: number;
	/** Context of the last request before it, in tokens. */
	context_tokens: number | null;
	entries: number;
	/** New lines, and how many of them a model had to condense. */
	lines: number;
	condensed: number;
	merges: number;
	/** Texts cut because the compactor failed or lost the author: memory of worse quality. */
	fallbacks: number;
	view_bytes_before: number;
	view_bytes_after: number;
	view_cap_bytes: number;
};

export class Obs {
	readonly #db: Db;
	readonly #report: (message: string, error?: unknown) => void;
	#closed = false;

	constructor(db: Db, report: (message: string, error?: unknown) => void) {
		this.#db = db;
		this.#report = report;
	}

	/** From here on writes are dropped: the database is closing. */
	close() {
		this.#closed = true;
	}

	async #insert(table: string, row: Record<string, string | number | null>) {
		if (this.#closed) return;
		const keys = Object.keys(row);
		try {
			await this.#db.run(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...Object.values(row));
		} catch (error) {
			if (!this.#closed) this.#report(`obs: ${table}`, error);
		}
	}

	request(purpose: Purpose, message: AssistantMessage, thinking: string | undefined) {
		const { usage } = message;
		return this.#insert("obs_requests", {
			ts: message.timestamp,
			purpose,
			model: message.model,
			thinking: message.thinkingLevel ?? thinking ?? null,
			input: usage.input,
			cache_read: usage.cacheRead,
			cache_write: usage.cacheWrite,
			output: usage.output,
			reasoning: usage.reasoning ?? null,
			cost: usage.cost.total,
			duration_ms: message.durationMs ?? null,
			stop: message.stopReason,
			tools: message.content.filter((b) => b.type === "toolCall").length,
			error: message.errorMessage?.slice(0, 300) ?? null,
		});
	}

	compaction(row: CompactionRow) {
		return this.#insert("obs_compactions", { ...row, blocking: row.blocking ? 1 : 0 });
	}

	tool(ts: number, name: string, failed: boolean, durationMs: number | undefined) {
		return this.#insert("obs_tools", { ts, name, failed: failed ? 1 : 0, duration_ms: durationMs ?? null });
	}

	/** One message of a person, from its arrival to the answer (or to the end of the run without one). */
	answer(message: { id: string; ts: number }, now: number, outcome: string) {
		return this.#insert("obs_answers", { ts: message.ts, message: message.id, wait_ms: now - message.ts, outcome });
	}

	/** `start` (with the settings in use), `reminder` (with its delay), `backup`, `push` (what became of one) and `error`. */
	event(kind: "start" | "reminder" | "backup" | "push" | "error", detail: string) {
		return this.#insert("obs_events", { ts: Date.now(), kind, detail: detail.slice(0, 500) });
	}

	/** Tokens the last successful request took, all of its prompt included. */
	async contextTokens(): Promise<number | null> {
		const row = await this.#db.get<{ n: number }>(
			"SELECT input + cache_read + cache_write AS n FROM obs_requests WHERE purpose = 'answer' AND stop NOT IN ('error', 'aborted') ORDER BY id DESC LIMIT 1",
		);
		return row?.n ?? null;
	}

	/** When the last request for an answer went to the model, failed or not: the prompt cache ages from there. */
	async lastAnswerRequest(): Promise<number | undefined> {
		const row = await this.#db.get<{ ts: number }>("SELECT ts FROM obs_requests WHERE purpose = 'answer' ORDER BY id DESC LIMIT 1");
		return row?.ts;
	}
}
