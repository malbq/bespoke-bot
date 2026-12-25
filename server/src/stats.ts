// The text of `bot stats`: what the obs_ tables say about the last days.
import type { Db } from "./db.ts";
import { INSTRUCTIONS_CHARS, Instructions } from "./instructions.ts";
import { lastLimits, type PushOutcome } from "./obs.ts";
import { formatTime } from "./time.ts";

const int = (n: number) => Math.round(n).toLocaleString("pt-BR");
const seconds = (ms: number | null | undefined) =>
	ms == null ? "-" : `${(ms / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} s`;
const percent = (part: number, whole: number) => (whole === 0 ? "-" : `${Math.round((100 * part) / whole)}%`);
const kib = (bytes: number) => `${int(bytes / 1024)} KiB`;
/** Nearest rank, over values in any order. */
export function quantile(values: number[], q: number): number | undefined {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];
}
function table(head: string[], rows: string[][]): string {
	const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]?.length ?? 0)));
	return [head, ...rows]
		.map((r) => `  ${r.map((c, i) => (i === 0 ? c.padEnd(width[i] ?? 0) : c.padStart(width[i] ?? 0))).join("  ")}`.trimEnd())
		.join("\n");
}

type Request = {
	model: string;
	thinking: string | null;
	purpose: string;
	input: number;
	cache_read: number;
	cache_write: number;
	output: number;
	cost: number;
	duration_ms: number | null;
	stop: string;
};
type Compaction = {
	ts: number;
	reason: string;
	blocking: number;
	outcome: string;
	duration_ms: number;
	context_tokens: number | null;
	context_after: number | null;
	lines: number;
	condensed: number;
	merges: number;
	fallbacks: number;
	view_bytes_after: number;
	view_cap_bytes: number;
};

export async function stats(db: Db, days: number, now = Date.now()): Promise<string> {
	const since = now - days * 86_400_000;
	const out: string[] = [`Últimos ${days} dias, até ${formatTime(now)}`];
	const section = (title: string, body: string) => out.push(`\n${title}\n${body}`);

	const answers = await db.all<{ wait_ms: number; outcome: string }>("SELECT wait_ms, outcome FROM obs_answers WHERE ts >= ?", since);
	const waits = answers.filter((a) => a.outcome === "done").map((a) => a.wait_ms);
	section(
		"Mensagens respondidas",
		answers.length === 0
			? "  nenhuma"
			: `  ${waits.length} de ${answers.length}; espera: metade até ${seconds(quantile(waits, 0.5))}, 95% até ${seconds(quantile(waits, 0.95))}`,
	);

	const requests = await db.all<Request>("SELECT * FROM obs_requests WHERE ts >= ?", since);
	const groups = Map.groupBy(
		requests,
		(r) =>
			`${r.model}${r.purpose === "answer" ? ` (${r.thinking ?? "-"})` : ""} · ${{ answer: "respostas", lines: "linhas", merge: "fusões", instructions: "instruções" }[r.purpose] ?? r.purpose}`,
	);
	const sum = (rows: Request[], pick: (r: Request) => number) => rows.reduce((n, r) => n + pick(r), 0);
	const prompt = (r: Request) => r.input + r.cache_read + r.cache_write;
	section(
		"Chamadas ao modelo (custo equivalente pela tabela da API; a assinatura não cobra por token)",
		groups.size === 0
			? "  nenhuma"
			: table(
					["modelo · uso", "chamadas", "falhas", "entrada", "do cache", "saída", "custo US$", "mediana", "p95"],
					[...groups]
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([key, rows]) => {
							const times = rows.flatMap((r) => (r.duration_ms === null ? [] : [r.duration_ms]));
							return [
								key,
								int(rows.length),
								int(rows.filter((r) => r.stop === "error").length),
								int(sum(rows, prompt)),
								percent(
									sum(rows, (r) => r.cache_read),
									sum(rows, prompt),
								),
								int(sum(rows, (r) => r.output)),
								sum(rows, (r) => r.cost).toFixed(4),
								seconds(quantile(times, 0.5)),
								seconds(quantile(times, 0.95)),
							];
						}),
				),
	);

	// Context after: the first good request since the compaction ended.
	const compactions = await db.all<Compaction>(
		`SELECT c.*, (SELECT r.input + r.cache_read + r.cache_write FROM obs_requests r WHERE r.purpose = 'answer'
			AND r.ts >= c.ts + c.duration_ms AND r.stop NOT IN ('error', 'aborted') ORDER BY r.ts LIMIT 1) AS context_after
		 FROM obs_compactions c WHERE c.ts >= ? ORDER BY c.ts DESC`,
		since,
	);
	const bad = compactions.reduce((n, c) => n + c.fallbacks, 0);
	section(
		"Compactações da memória",
		compactions.length === 0
			? "  nenhuma"
			: `  ${compactions.length}; ${compactions.filter((c) => c.blocking).length} seguraram uma resposta; ${compactions.filter((c) => c.outcome !== "summary").length} falharam; ${bad} textos cortados por falha do compactor\n${table(
					["quando", "motivo", "levou", "contexto antes", "depois", "linhas", "resumidas", "fusões", "view", "do teto"],
					compactions
						.slice(0, 10)
						.map((c) => [
							formatTime(c.ts),
							`${{ manual: "pausa", threshold: "tamanho", overflow: "estouro" }[c.reason] ?? c.reason}${c.blocking ? " (segurou)" : ""}`,
							seconds(c.duration_ms),
							c.context_tokens === null ? "-" : int(c.context_tokens),
							c.context_after === null ? "-" : int(c.context_after),
							int(c.lines),
							int(c.condensed),
							int(c.merges),
							kib(c.view_bytes_after),
							percent(c.view_bytes_after, c.view_cap_bytes),
						]),
				)}`,
	);

	const uses = await db.all<{ name: string; failed: number; duration_ms: number | null }>(
		"SELECT name, failed, duration_ms FROM obs_tools WHERE ts >= ?",
		since,
	);
	const tools = [...Map.groupBy(uses, (u) => u.name)].sort(([, a], [, b]) => b.length - a.length);
	section(
		"Ferramentas",
		tools.length === 0
			? "  nenhuma"
			: table(
					["nome", "usos", "erros", "mediana", "p95"],
					tools.map(([name, all]) => {
						const times = all.flatMap((u) => (u.duration_ms === null ? [] : [u.duration_ms]));
						return [
							name,
							int(all.length),
							int(all.filter((u) => u.failed).length),
							seconds(quantile(times, 0.5)),
							seconds(quantile(times, 0.95)),
						];
					}),
				),
	);

	const pushes = await db.all<{ detail: string; n: number }>(
		"SELECT detail, COUNT(*) AS n FROM obs_events WHERE ts >= ? AND kind = 'push' GROUP BY detail ORDER BY n DESC",
		since,
	);
	const became: Record<PushOutcome, string> = { sent: "entregues ao Google", off: "sem notificação no aparelho", failed: "falharam" };
	section(
		"Notificações, por aparelho",
		pushes.length === 0 ? "  nenhuma" : `  ${pushes.map((p) => `${int(p.n)} ${became[p.detail as PushOutcome] ?? p.detail}`).join("; ")}`,
	);

	// In the prompt of every request, so worth watching as it grows.
	const instructions = await new Instructions(db).current();
	section("Instruções do grupo, no prompt", `  ${int(instructions?.text.length ?? 0)} de ${int(INSTRUCTIONS_CHARS)} caracteres`);

	const limits = await lastLimits(db);
	if (limits !== undefined) {
		const window = (p: number, minutes: number, reset: number) =>
			`${minutes >= 1440 ? `${minutes / 1440} dias` : `${minutes / 60} h`}: ${now >= reset ? "renovada desde a última medida" : `${p}% (renova ${formatTime(reset)})`}`;
		section(
			`Uso da assinatura${limits.plan ? ` (${limits.plan})` : ""}, medido em ${formatTime(limits.ts)}`,
			`  janela de ${window(limits.short_percent, limits.short_minutes, limits.short_reset_at)}\n  janela de ${window(limits.long_percent, limits.long_minutes, limits.long_reset_at)}`,
		);
	}

	const events = await db.all<{ ts: number; kind: string; detail: string }>(
		"SELECT ts, kind, detail FROM obs_events WHERE ts >= ? AND kind IN ('start', 'backup', 'error') ORDER BY id DESC",
		since,
	);
	for (const [kind, title] of [
		["error", "Erros"],
		["backup", "Backups"],
		["start", "Partidas do serviço"],
	] as const) {
		const rows = events.filter((e) => e.kind === kind);
		section(
			`${title}: ${rows.length}`,
			rows
				.slice(0, 5)
				.map((e) => `  ${formatTime(e.ts)}  ${e.detail}`)
				.join("\n"),
		);
	}
	return out.join("\n").trimEnd();
}
