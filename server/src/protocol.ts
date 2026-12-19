// The messages between the app and the VM, the one definition both sides follow. The handshake and the rules around
// them are in the app-protocol skill; a test keeps its list in step with these types.

/**
 * Noise msg1, app → VM. `after`: the last seq the app has; what came later follows the handshake.
 */
export type Hello = { v: 1; pair?: string; label?: string; after?: number };

/** ISO 8601 with `Z` or an offset, like 2026-12-19T22:30:15.123-03:00. The VM always sends `Z`. */
export type Instant = string;

export type ChatInfo = { id: string; title: string; parent: string | null };

/** Noise msg2, VM → app. A refusal is followed by close 4001. */
export type Welcome =
	| { ok: true; person: string; device: string; lastSeq: number; chats: ChatInfo[] }
	| { ok: false; error: "version" | "unknown_device" | "bad_code" | "try_later" };

export type ClientMessage =
	/** `id` comes from the app, so a resend is not a second message. Without `chat`, the first chat.
	 * `at`: the device's clock, with its offset, which says what the person means by "tomorrow at nine". The VM
	 * orders messages by its own clock. */
	| { type: "send"; id: string; chat?: string; text: string; at: Instant }
	| { type: "ack"; seq: number }
	| { type: "sync"; after: number }
	| { type: "ping" }
	| { type: "typing"; chat?: string }
	| { type: "push"; token: string | null };

export type ServerMessage =
	| { type: "ok"; id: string; seq: number }
	/** Can arrive twice (a sync racing a live message): the app keeps them by seq. `cut`: too big for a frame. */
	| { type: "msg"; seq: number; id: string; chat: string; author: string; text: string; ts: Instant; cut?: true }
	| { type: "synced"; seq: number; more: boolean }
	| { type: "pong" }
	| { type: "typing"; chat: string; person: string }
	/** The whole list, sent again when it changes. */
	| { type: "chats"; chats: ChatInfo[] }
	/** Use of the ChatGPT plan as of the bot's last request (`at`), after the handshake and when it changes. */
	| { type: "plan"; at: Instant; name: string | null; windows: PlanWindow[] }
	| { type: "error"; id?: string; error: "json" | "type" | "id" | "chat" | "text" | "at" };

type PlanWindow = { minutes: number; percent: number; resetAt: Instant };
