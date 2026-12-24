// The messages between the app and the VM, the one definition both sides follow. The handshake and the rules around
// them are in the app-protocol skill; a test keeps its list in step with these types.

/** Noise msg1, app → VM. `pair`: the code from the QR, on the first connection only. `name`: what the person typed;
 * with `pair`, it names the new person, or renames the one the code is for. */
export type Hello = { v: 1; pair?: string; name?: string };

/** ISO 8601 with `Z` or an offset, like 2026-12-19T22:30:15.123-03:00. The VM always sends `Z`. */
export type Instant = string;

/** Noise msg2, VM → app. A refusal is followed by close 4001. `name`: the name is invalid or someone else's. */
export type Welcome =
	{ ok: true; person: string; device: string } | { ok: false; error: "version" | "unknown_device" | "bad_code" | "name" | "try_later" };

export type ClientMessage =
	/** `id` comes from the app, so a resend is not a second message. `at`: the device's clock, with its offset, which
	 * says what the person means by "tomorrow at nine". The VM orders messages by its own clock. `files`: ids of
	 * complete uploads, at most 10; with them, `text` may be empty. */
	| { type: "send"; id: string; text: string; at: Instant; files?: string[] }
	/** One part of a file, up to 32 KiB before base64, at most 25 MiB in all. `id` comes from the app; the first part
	 * fixes `name`, `mime` and `size`. The VM writes a part only where its bytes end, and answers `uploaded`, from which
	 * the app goes on, also after a reconnect. Parts can follow one another without waiting. */
	| { type: "upload"; id: string; name: string; mime: string; size: number; offset: number; data: string }
	/** Asks for up to 32 KiB of a file in a message, from `offset`. */
	| { type: "download"; id: string; offset: number }
	/** The device stored everything up to `seq`. A message it does not confirm in time goes to it by push. */
	| { type: "ack"; seq: number }
	/** Asks for what came after `after`, the last seq the app has: the first thing to send on a connection. */
	| { type: "sync"; after: number }
	/** Replaces the group's instructions to the bot; empty clears them. `version`: the one it was edited from, 0 when
	 * there was none. If another was saved meanwhile, by a person or the bot, the bot joins the two and saves the result
	 * as its own; the error `conflict` only when it could not. */
	| { type: "instructions"; version: number; text: string }
	/** Changes the person's name; everyone gets the new `people`. The error `name`: invalid or someone else's. */
	| { type: "name"; name: string }
	/** Changes the bot's name, for everyone; everyone gets the new `people`. The error `bot_name`: invalid or a person's. */
	| { type: "bot_name"; name: string }
	/** Where a push reaches this device: its Firebase Installation ID, or null while the person has notifications off. */
	| { type: "push"; token: string | null };

export type ServerMessage =
	| { type: "ok"; id: string; seq: number }
	/** Everyone in the chat, the bot too (id `bot`), after the handshake and when someone joins or a name changes.
	 * Authors are these ids; the app shows each with the name it has now. */
	| { type: "people"; people: { id: string; name: string }[] }
	/** Can arrive twice (a sync racing a live message): the app keeps them by seq. `cut`: too big for a frame. */
	| { type: "msg"; seq: number; id: string; author: string; text: string; ts: Instant; cut?: true; files?: FileInfo[] }
	/** How many bytes of the upload `id` the VM holds: the next part starts there. Complete when it equals the size. */
	| { type: "uploaded"; id: string; size: number }
	/** Bytes of a file from `offset`, base64; `size`: the whole file's. */
	| { type: "part"; id: string; offset: number; size: number; data: string }
	| { type: "synced"; seq: number; more: boolean }
	/** The bot is working on an answer, or stopped. After the handshake and when it changes; off comes after the answer. */
	| { type: "answering"; on: boolean }
	/** The group's instructions and who wrote them (a person's id, or `bot`), after the handshake (if anyone ever did) and when they change. */
	| { type: "instructions"; version: number; text: string; person: string; at: Instant }
	/** Use of the ChatGPT plan as of the bot's last request (`at`), after the handshake and when it changes. */
	| { type: "plan"; at: Instant; name: string | null; windows: PlanWindow[] }
	| {
			type: "error";
			id?: string;
			error: "json" | "type" | "id" | "text" | "at" | "instructions" | "conflict" | "name" | "bot_name" | "upload" | "files" | "file";
	  };

type FileInfo = { id: string; name: string; mime: string; size: number };

type PlanWindow = { minutes: number; percent: number; resetAt: Instant };

/** What a push carries, sealed for the device (Noise K) and in base64, in the field `m` of the FCM message: enough for
 * the notification; `author` is a name. The message itself comes by `sync` when the app opens. `text` is cut, and has the files' names when
 * the message has no text. */
export type PushNotice = { seq: number; author: string; text: string };
