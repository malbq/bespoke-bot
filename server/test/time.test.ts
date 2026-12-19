import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { ChatLog } from "../src/chatlog.ts";
import { openDb } from "../src/db.ts";
import { formatTime, offsetAt, parseInstant } from "../src/time.ts";

const instant = fc.integer({ min: 0, max: 4_000_000_000_000 });

describe("time", () => {
	it("reads back the instant it writes", async () => {
		await fc.assert(fc.property(instant, (ts) => assert.equal(parseInstant(formatTime(ts)), Math.floor(ts / 60_000) * 60_000)));
	});

	it("turns any person's wall time, with its offset, into the same instant", async () => {
		const zone = fc.constantFrom("America/Sao_Paulo", "UTC", "America/New_York", "Asia/Kolkata", "Australia/Lord_Howe");
		await fc.assert(
			fc.property(instant, zone, (ts, timeZone) => {
				const minute = Math.floor(ts / 60_000) * 60_000;
				const written = formatTime(minute, timeZone);
				assert.equal(parseInstant(written), minute);
				const wall = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "short" }).format(minute);
				assert.equal(written.slice(0, 16), wall.replace(" ", "T"));
			}),
		);
	});

	it("refuses wall time without an offset, and unknown zones", () => {
		for (const text of ["2026-12-20T09:00", "2026-12-20", "amanhã", "", "2026-13-20T09:00Z"])
			assert.ok(Number.isNaN(parseInstant(text)), text);
		assert.equal(offsetAt("Lua/Cratera", 0), undefined);
	});

	it("adds the time zone to a database from before it", async () => {
		const dir = await mkdtemp(join(tmpdir(), "bot-time-"));
		const path = join(dir, "old.sqlite");
		const old = new DatabaseSync(path);
		old.exec(`CREATE TABLE chat_devices (id TEXT PRIMARY KEY, person TEXT NOT NULL, label TEXT NOT NULL, public_key BLOB NOT NULL UNIQUE,
			fcm_token TEXT, acked_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER)`);
		old.close();
		for (let i = 0; i < 2; i++) {
			const db = await openDb(path);
			const chatlog = new ChatLog(db);
			await chatlog.addPerson("ana");
			assert.deepEqual(
				(await chatlog.people()).map((p) => p.time_zone),
				[null],
			);
			await db.close();
		}
		await rm(dir, { recursive: true, force: true });
	});
});
