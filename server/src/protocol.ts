// The messages between the app and the VM, the one definition both sides follow. The handshake and the rules around
// them are in the app-protocol skill; a test keeps its list in step with these types.

/**
 * Noise msg1, app → VM. `after`: the last seq the app has; what came later follows the handshake. `timeZone`: the
 * device's, as an IANA name, so the bot knows what its person means by a time. Every time on the wire is UTC, in ms.
 */
export type Hello = { v: 1; pair?: string; label?: string; after?: number; timeZone?: string };

export type ChatInfo = { id: string; title: string; parent: string | null };

/** Noise msg2, VM → app. A refusal is followed by close 4001. */
export type Welcome =
	| { ok: true; person: string; device: string; lastSeq: number; chats: ChatInfo[] }
	| { ok: false; error: "version" | "unknown_device" | "bad_code" | "try_later" };

export type ClientMessage =
	/** `id` comes from the app, so a resend is not a second message. Without `chat`, the first chat. */
	| { type: "send"; id: string; chat?: string; text: string }
	| { type: "ack"; seq: number }
	| { type: "sync"; after: number }
	| { type: "ping" }
	| { type: "typing"; chat?: string }
	| { type: "push"; token: string | null };

export type ServerMessage =
	| { type: "ok"; id: string; seq: number }
	/** Can arrive twice (a sync racing a live message): the app keeps them by seq. `cut`: too big for a frame. */
	| { type: "msg"; seq: number; id: string; chat: string; author: string; text: string; ts: number; cut?: true }
	| { type: "synced"; seq: number; more: boolean }
	| { type: "pong" }
	| { type: "typing"; chat: string; person: string }
	/** The whole list, sent again when it changes. */
	| { type: "chats"; chats: ChatInfo[] }
	/** Use of the ChatGPT plan as of the bot's last request (`at`), after the handshake and when it changes. */
	| { type: "plan"; at: number; name: string | null; windows: PlanWindow[] }
	| { type: "error"; id?: string; error: "json" | "type" | "id" | "chat" | "text" };

type PlanWindow = { minutes: number; percent: number; resetAt: number };
