import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { ChatLog } from "../src/chatlog.ts";
import { openDb } from "../src/db.ts";
import { formatTime, offsetOf, parseInstant } from "../src/time.ts";

const instant = fc.integer({ min: 0, max: 4_000_000_000_000 });

describe("time", () => {
	it("reads back the instant it writes", async () => {
		await fc.assert(fc.property(instant, (ts) => assert.equal(parseInstant(formatTime(ts)), Math.floor(ts / 60_000) * 60_000)));
	});

	it("writes the same instant on any clock, and knows which clock it was", async () => {
		const clock = fc.integer({ min: -12 * 4, max: 14 * 4 }).map((quarters) => quarters * 15);
		await fc.assert(
			fc.property(instant, clock, (ts, offset) => {
				const minute = Math.floor(ts / 60_000) * 60_000;
				const written = formatTime(minute, offset);
				assert.equal(parseInstant(written), minute);
				assert.equal(offsetOf(written), offset);
				assert.equal(written.slice(0, 16), new Date(minute + offset * 60_000).toISOString().slice(0, 16));
			}),
		);
	});

	it("refuses wall time without an offset", () => {
		for (const text of ["2026-12-20T09:00", "2026-12-20", "amanhã", "", "2026-13-20T09:00Z"]) {
			assert.ok(Number.isNaN(parseInstant(text)), text);
			assert.equal(offsetOf(text), undefined, text);
		}
	});

	it("upgrades a database from before the offsets, once", async () => {
		const dir = await mkdtemp(join(tmpdir(), "bot-time-"));
		const path = join(dir, "old.sqlite");
		const old = new DatabaseSync(path);
		old.exec(`CREATE TABLE chat_devices (id TEXT PRIMARY KEY, person TEXT NOT NULL, label TEXT NOT NULL, public_key BLOB NOT NULL UNIQUE,
			fcm_token TEXT, acked_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER, time_zone TEXT);
			CREATE TABLE chat_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, chat TEXT NOT NULL, entry_id TEXT,
			author TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL, submitted INTEGER NOT NULL DEFAULT 0);
			INSERT INTO chat_messages (id, chat, author, text, ts) VALUES ('m1', 'geral', 'ana', 'oi', 1);`);
		old.close();
		for (let i = 0; i < 2; i++) {
			const db = await openDb(path);
			const kept = await new ChatLog(db).message("m1");
			assert.deepEqual([kept?.text, kept?.utc_offset], ["oi", null]);
			assert.ok(!(await db.all<{ name: string }>("PRAGMA table_info(chat_devices)")).some((c) => c.name === "time_zone"));
			await db.close();
		}
		await rm(dir, { recursive: true, force: true });
	});
});
