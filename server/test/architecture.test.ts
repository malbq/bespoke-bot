// The project's rules a tool can check, so they need no prose in AGENTS.md. A failure says what to do instead.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";

const SERVER = resolve(import.meta.dirname, "..");
const ROOT = resolve(SERVER, "..");
const files = (dir: string) =>
	readdirSync(join(SERVER, dir), { recursive: true, encoding: "utf8" })
		.filter((f) => f.endsWith(".ts"))
		.map((f) => join(dir, f));
const read = (file: string) => readFileSync(join(SERVER, file), "utf8");
const doc = (path: string) => readFileSync(join(ROOT, path), "utf8");
const imports = (file: string) => [...read(file).matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((m) => m[1] ?? "");
const local = (file: string) =>
	imports(file)
		.filter((i) => i.startsWith("."))
		.map((i) => relative(SERVER, resolve(SERVER, dirname(file), i)));
function reach(file: string, seen = new Set<string>()): Set<string> {
	for (const next of local(file)) if (!seen.has(next)) reach(next, seen.add(next));
	return seen;
}
const src = files("src");
const only = (allowed: string[], match: (file: string) => boolean, why: string) =>
	assert.deepEqual(
		src.filter(match).filter((f) => !allowed.includes(f)),
		[],
		why,
	);

describe("architecture", () => {
	it("has no import cycles", () => {
		for (const file of src) assert.ok(!reach(file).has(file), `${file} imports itself, through other modules`);
	});

	it("keeps the single writer: the CLI never reaches the Harness", () => {
		const reached = [...reach("src/cli.ts")];
		for (const f of ["src/core.ts", "src/gateway.ts", "src/memory/extension.ts"]) {
			assert.ok(!reached.includes(f), `cli.ts reaches ${f}; only the service opens the Harness`);
		}
	});

	it("keeps the layers", () => {
		for (const f of src.filter((f) => f.startsWith("src/memory/"))) {
			const up = local(f).filter((i) => ["src/core.ts", "src/gateway.ts", "src/main.ts"].includes(i));
			assert.deepEqual(up, [], `${f}: the memory is used by the core, not the other way around`);
		}
		assert.deepEqual(imports("src/protocol.ts"), [], "protocol.ts is the contract the app copies: types only, no imports");
		only(["src/gateway.ts"], (f) => imports(f).includes("ws"), "only the gateway speaks WebSocket");
		only(["src/config.ts"], (f) => read(f).includes("process.env"), "settings come from config.ts");
	});

	it("uses only the ChatGPT subscription", () => {
		only(["src/models.ts"], (f) => imports(f).some((i) => i.includes("/providers/")), "providers are set up in models.ts");
		const providers = imports("src/models.ts").filter((i) => i.includes("/providers/"));
		assert.deepEqual(providers, ["@earendil-works/pi-ai/providers/openai"]);
		only([], (f) => /API_KEY/.test(read(f)), "no API keys: the model runs on the subscription");
	});

	it("resizes images with pi-images", () => {
		only(
			[],
			(f) =>
				imports(f).some(
					(i) => i.startsWith("@earendil-works/pi-durable/images/") && i !== "@earendil-works/pi-durable/images/pi-images/node",
				),
			"use images/pi-images/node: the answer waits for the photo, and the other one (Photon) takes 1 s for 12 MP, not 0.15 s",
		);
	});

	it("goes only to addresses whose docs offer them for this", () => {
		const known = doc(".agents/skills/architecture/SKILL.md").split("### Serviços de fora")[1]?.split("\n#")[0] ?? "";
		for (const f of [...src, ...files("scripts")]) {
			for (const [, host = ""] of read(f).matchAll(/https?:\/\/([\w-]+(?:\.[\w-]+)+)/g)) {
				if (host === "127.0.0.1" || host.endsWith("example.com")) continue;
				assert.ok(
					known.includes(`\`${host}\``),
					`${f}: before using ${host}, read its terms and the docs that offer it, and add it to the table "Serviços de fora" of the architecture skill`,
				);
			}
		}
	});

	it("has no time zones", () => {
		const local = /Intl\.|toLocale(Date|Time)String|toLocaleString\(.*(Style|timeZone)|\.get(FullYear|Month|Date|Day|Hours|Minutes)\(/;
		only(
			[],
			(f) => local.test(read(f)),
			"times are UTC timestamps inside and ISO 8601 with an offset outside (time.ts); local time is the app's job",
		);
	});

	it("names every table by its owner", () => {
		for (const f of src) {
			for (const [, table] of read(f).matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)) {
				assert.match(table ?? "", /^(chat|mem|obs)_/, `${f}: ${table} needs a chat_, mem_ or obs_ prefix; pi_ is pi-durable's`);
			}
		}
	});

	it("keeps the tests away from production", () => {
		for (const f of files("test").filter((f) => !f.endsWith("architecture.test.ts"))) {
			assert.doesNotMatch(read(f), /\/var\/lib\/bot|\/etc\/bot|8787|loadConfig/, `${f}: use a temporary folder and port 0`);
			if (f !== "test/models.test.ts")
				assert.doesNotMatch(
					read(f),
					/subscriptionModels/,
					`${f}: use the faux provider; only models.test.ts has the real one, over a false fetch`,
				);
			if (f !== "test/installation.ts")
				assert.doesNotMatch(
					read(f),
					/(src\/|")(main|cli)\.ts/,
					`${f}: start programs with installation(), which gives them a folder of their own`,
				);
		}
	});

	it("has no test that waits for a time", () => {
		for (const f of files("test").filter((f) => f !== "test/rig.ts" && f !== "test/architecture.test.ts"))
			assert.doesNotMatch(
				read(f),
				/timers\/promises|new Promise\(\(\w+\) => setTimeout/,
				`${f}: wait for what should happen, with until() of rig.ts, or move a clock (stoppedClock, t.mock.timers)`,
			);
	});

	it("has no dead exports", () => {
		const all = [...src, ...files("test"), ...files("scripts")].map((f) => [f, read(f)] as const);
		for (const file of src) {
			for (const [, name] of read(file).matchAll(/^export (?:async )?(?:const|function|class|type) (\w+)/gm)) {
				const used = all.some(([other, text]) => other !== file && new RegExp(`\\b${name}\\b`).test(text));
				assert.ok(used, `${file}: nothing else uses ${name}; drop the export, or the code`);
			}
		}
	});

	it("pins every dependency", () => {
		const { dependencies, devDependencies } = JSON.parse(read("package.json"));
		for (const [name, version] of Object.entries({ ...dependencies, ...devDependencies })) {
			assert.match(String(version), /^\d+\.\d+\.\d+$/, `${name}: install with npm i -E`);
		}
	});
});

describe("docs", () => {
	const skills = ".agents/skills";

	it("live only where the project keeps them", () => {
		for (const path of ["CLAUDE.md", "HANDOFF.md", ".claude"]) {
			assert.ok(!existsSync(join(ROOT, path)), `${path}: use AGENTS.md, a skill or TODO.md`);
		}
	});

	it("list every protocol message and error", () => {
		const skill = doc(`${skills}/app-protocol/SKILL.md`);
		const code = read("src/protocol.ts");
		for (const [, type] of code.matchAll(/type: "(\w+)"/g))
			assert.match(skill, new RegExp(`- \`${type}\\b`), `app-protocol: ${type} is missing`);
		for (const [, union] of code.matchAll(/error: ((?:"\w+"(?: \| )?)+)/g)) {
			for (const [, error] of (union ?? "").matchAll(/"(\w+)"/g))
				assert.ok(skill.includes(`\`${error}\``), `app-protocol: error ${error} is missing`);
		}
	});

	it("list no protocol message that is gone", () => {
		const [, body] = doc(`${skills}/app-protocol/SKILL.md`).split("## Mensagens depois do handshake");
		const types = new Set([...read("src/protocol.ts").matchAll(/type: "(\w+)"/g)].map((m) => m[1] ?? ""));
		const [section = ""] = (body ?? "").split("\n## ");
		for (const [, type = ""] of section.matchAll(/^- `(\w+)/gm)) assert.ok(types.has(type), `app-protocol: ${type} is gone`);
	});

	it("list every setting and CLI command", () => {
		const readme = doc("README.md");
		const ops = doc(`${skills}/vm-ops/SKILL.md`);
		for (const [, name] of read("src/config.ts").matchAll(/env\.(BOT_\w+)/g)) {
			assert.ok(readme.includes(`\`${name}\``), `README.md: ${name} is missing`);
			assert.ok(ops.includes(`\`${name}\``), `vm-ops: ${name} is missing`);
		}
		for (const [, name = "", model = ""] of read("src/config.ts").matchAll(/env\.(BOT_\w+) \?\? "", "([^"]+)"/g)) {
			for (const [path, text] of Object.entries({ "README.md": readme, "vm-ops": ops })) {
				const row = text.split("\n").find((line) => line.startsWith(`| \`${name}\``)) ?? "";
				assert.ok(row.includes(model), `${path}: the default of ${name} is ${model}`);
			}
			assert.ok(doc("AGENTS.md").includes(model.split("/")[1] ?? model), `AGENTS.md: the default of ${name} is ${model}`);
		}
		for (const [, name] of read("src/cli.ts").matchAll(/case "(\w+)"/g)) {
			if (name !== "help") assert.match(readme, new RegExp(`\`bot ${name}\\b`), `README.md: bot ${name} is missing`);
			assert.match(ops, new RegExp(`- \`${name}\\b`), `vm-ops: ${name} is missing`);
		}
	});

	it("point to files that exist", () => {
		for (const path of ["AGENTS.md", "TODO.md", ...readdirSync(join(ROOT, skills)).map((s) => `${skills}/${s}/SKILL.md`)]) {
			for (const [, file] of doc(path).matchAll(/`((?:server|src|test|deploy|scripts)\/[\w./-]+\.(?:ts|sh|service|json))`/g)) {
				assert.ok(
					existsSync(join(ROOT, file ?? "")) || existsSync(join(SERVER, file ?? "")),
					`${path} mentions ${file}, which does not exist`,
				);
			}
		}
	});
});
