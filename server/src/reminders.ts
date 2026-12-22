// Reminders and routines: a table and a timer of our own, so they do not depend on the agent library. The table is the
// truth: at start, whatever came due while the service was down goes out at once, once. The core says what "going
// out" means: a reminder sends its text to the chat, a routine (task) gives it to the bot to do. Either can repeat.
import type { Db } from "./db.ts";
import type { Report } from "./memory/compactor.ts";
import { addDuration, parseDuration } from "./time.ts";

export type Reminder = {
	id: number;
	at: number;
	text: string;
	task: 0 | 1;
	every: string | null;
	first_at: number | null;
	utc_offset: number | null;
};
const COLUMNS = "id, at, text, task, every, first_at, utc_offset";

/** A repeat, and the clock (minutes from UTC) its days and months are counted on. */
type Repeat = { task: boolean; every?: string; offset?: number };

/** After a repeating one went out: its next time after `now`, skipping the ones a long stop missed. */
export function nextTime(reminder: Reminder, now: number): number | undefined {
	const duration = reminder.every === null ? undefined : parseDuration(reminder.every);
	if (duration === undefined) return undefined;
	const start = reminder.first_at ?? reminder.at;
	let times = 1;
	while (addDuration(start, duration, times, reminder.utc_offset ?? 0) <= Math.max(now, reminder.at)) times++;
	return addDuration(start, duration, times, reminder.utc_offset ?? 0);
}

/** The longest sleep: a clock that jumps, or a delivery that failed, waits no more than this. */
const MAX_SLEEP_MS = 60_000;

type ReminderOptions = {
	db: Db;
	now: () => number;
	/** Delivers one reminder. Safe to repeat: after a crash, or an error in it, it is called again. */
	fire: (reminder: Reminder) => Promise<void>;
	report: Report;
};

export class Reminders {
	readonly #options: ReminderOptions;
	#timer: NodeJS.Timeout | undefined;
	#started = false;
	/** The round of deliveries under way, if any. */
	#round: Promise<void> = Promise.resolve();

	constructor(options: ReminderOptions) {
		this.#options = options;
	}

	/** From here on reminders go out, the overdue ones first. */
	start() {
		this.#started = true;
		this.#wake(0);
	}

	/** Stops the timer and waits for a delivery under way. */
	async close() {
		this.#started = false;
		clearTimeout(this.#timer);
		await this.#round;
	}

	/** Sets a reminder. `key` names the request: a repeated one returns the reminder it already set. */
	async add(key: string, at: number, text: string, repeat: Repeat = { task: false }): Promise<Reminder> {
		const { db, now } = this.#options;
		await db.run(
			"INSERT OR IGNORE INTO chat_reminders (key, at, text, created_at, task, every, first_at, utc_offset) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			key,
			at,
			text,
			now(),
			repeat.task ? 1 : 0,
			repeat.every ?? null,
			repeat.every === undefined ? null : at,
			repeat.offset ?? null,
		);
		const row = await db.get<Reminder>(`SELECT ${COLUMNS} FROM chat_reminders WHERE key = ?`, key);
		if (row === undefined) throw new Error(`reminder ${key} was not stored`);
		await this.#arm();
		return row;
	}

	/** The next ones first. */
	pending() {
		return this.#options.db.all<Reminder>(`SELECT ${COLUMNS} FROM chat_reminders WHERE status = 'pending' ORDER BY at, id`);
	}

	async cancel(id: number) {
		return (
			(await this.#options.db.runCounted("UPDATE chat_reminders SET status = 'cancelled' WHERE id = ? AND status = 'pending'", id)) > 0
		);
	}

	async #arm() {
		const next = await this.#options.db.get<{ at: number | null }>("SELECT MIN(at) AS at FROM chat_reminders WHERE status = 'pending'");
		if (next?.at != null) this.#wake(next.at - this.#options.now());
	}

	#wake(ms: number) {
		if (!this.#started) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(
			() => {
				// One round at a time, also when a new reminder arms the timer in the middle of one.
				this.#round = this.#round.then(() => this.#deliver()).catch((error) => this.#options.report("reminders", error));
			},
			Math.min(Math.max(ms, 0), MAX_SLEEP_MS),
		);
		this.#timer.unref();
	}

	async #deliver() {
		const { db, now, fire, report } = this.#options;
		let failed = false;
		for (const reminder of await this.pending()) {
			if (!this.#started || reminder.at > now()) break;
			try {
				await fire(reminder);
				const next = nextTime(reminder, now());
				if (next === undefined) await db.run("UPDATE chat_reminders SET status = 'sent' WHERE id = ?", reminder.id);
				else await db.run("UPDATE chat_reminders SET at = ? WHERE id = ?", next, reminder.id);
			} catch (error) {
				failed = true;
				report(`reminder ${reminder.id} was not delivered`, error);
			}
		}
		if (!this.#started) return;
		if (failed) this.#wake(MAX_SLEEP_MS);
		else await this.#arm();
	}
}
