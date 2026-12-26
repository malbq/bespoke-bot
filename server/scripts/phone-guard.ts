// The phone of the app's tests is somebody's own: before an agent's command runs, refuses one that would change more of
// it than the development app. A hook of Claude Code (PreToolUse, Bash; set up in the vm-ops skill): the call comes as
// JSON in the stdin, and exit code 2 refuses it, with the reason in the stderr. It stops mistakes, not ill will.
import { text } from "node:stream/consumers";

const OURS = /\bdev\.malbq\.bot\.dev(?![\w.])/;
const RULES: { does: RegExp; unless?: (part: string, command: string) => boolean; why: string }[] = [
	{
		does: /\b(?:trim-caches|kill-all|reboot|locksettings|settings\s+(?:put|delete|reset)|content\s+(?:insert|update|delete)|svc\s+\w+\s+\w+)\b/,
		why: "it changes the whole phone",
	},
	{
		does: /\b(?:pm|am|cmd\s+(?:package|activity))\s+(?:clear|uninstall|install|disable|enable|suspend|hide|grant|revoke|force-stop|kill|start|broadcast)|\buninstall\s/,
		unless: (part) => OURS.test(part),
		why: "it is not about the development app; write dev.malbq.bot.dev in full, next to it",
	},
	{
		does: /(?:\badb|\$\{?\w+\}?)"?\s+(?:-s\s+\S+\s+)?install(?:-multiple)?\s/,
		unless: (part) => part.includes("debug"),
		why: "only the debug build goes to the phone from here; people's app comes from Google Play",
	},
	{
		does: /\binput\s+(?:tap|swipe|text|keyevent|draganddrop|motionevent)\b/,
		unless: (_, command) => command.includes("mCurrentFocus") && OURS.test(command),
		why: "check in the same command that the development app is in front (dumpsys window, mCurrentFocus)",
	},
];

const { tool_input } = JSON.parse(await text(process.stdin)) as { tool_input?: { command?: string } };
const command = tool_input?.command ?? "";
if (/\badb\b/.test(command)) {
	for (const part of command.split(/[;&|\n]/)) {
		const rule = RULES.find((r) => r.does.test(part) && !r.unless?.(part, command));
		if (rule === undefined) continue;
		console.error(`phone-guard: refused “${part.trim()}”: ${rule.why} (android-app skill)`);
		process.exit(2);
	}
}
