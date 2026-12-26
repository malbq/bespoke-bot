// The hook that keeps an agent's hands off the owner's phone, run as Claude Code runs it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { it } from "node:test";

async function guard(command: string) {
	const child = spawn(process.execPath, ["scripts/phone-guard.ts"], { cwd: `${import.meta.dirname}/..` });
	child.stdin.end(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
	const reason = text(child.stderr);
	const code = await new Promise((resolve) => child.on("close", resolve));
	return { code, reason: await reason };
}

const FRONT = "$A shell dumpsys window | grep mCurrentFocus | grep -q dev.malbq.bot.dev/";
const CASES: [command: string, refused?: RegExp][] = [
	["ls && npm uninstall x"],
	["adb devices; adb connect 192.0.2.1:5555"],
	["A=~/platform-tools/adb; $A install -r build/outputs/apk/debug/bot-debug.apk && $A shell am start -n dev.malbq.bot.dev/x.Main"],
	["A=adb; $A shell pm clear dev.malbq.bot.dev; $A logcat -d"],
	[`A=adb; ${FRONT} && $A shell input tap 1 2`],

	["adb shell pm trim-caches 999G dev.malbq.bot.dev", /whole phone/],
	["A=adb; $A -s x shell 'settings put global zen_mode 0'", /whole phone/],
	["adb shell pm clear dev.malbq.bot", /not about the development app/],
	["adb devices; adb uninstall dev.malbq.bot", /not about the development app/],
	["P=com.example.other; adb shell am force-stop $P", /not about the development app/],
	["adb shell am start -n dev.malbq.bot.devel/x.Main", /not about the development app/],
	["P='adb -s x'; $P install -r bot-release.apk", /only the debug build/],
	["adb shell input tap 1 2", /in front/],
];

it("lets a command touch only the development app on the phone", async () => {
	const found = await Promise.all(CASES.map(([command]) => guard(command)));
	for (const [i, [command, refused]] of CASES.entries()) {
		assert.equal(found[i]?.code, refused ? 2 : 0, `${command}\n${found[i]?.reason}`);
		if (refused) assert.match(found[i]?.reason ?? "", refused, command);
	}
});
