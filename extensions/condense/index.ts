/**
 * condense — compact tool activity in the Pi transcript.
 *
 * Every tool call (built-in, MCP, extension tools) collapses to two short lines:
 *
 *   ▸ bash  npm test --silent
 *     ↳ 42 tests passed, 1 skipped; no failures
 *
 * The "↳" line is written by a small summarizer subagent (a cheap model with its
 * own system prompt and isolated context) that runs in the background after each
 * tool finishes. Until it answers — or for tools where a heuristic is good enough —
 * a local heuristic summary is shown. Expand tool output (ctrl+o) to see the
 * original, full rendering.
 *
 * Summaries are cached per session in ~/.pi/agent/condense/cache/<sessionId>.json,
 * so resumed sessions keep them. Nothing is added to the session or model context.
 *
 * Commands:
 *   /condense                 show status
 *   /condense on|off          enable / disable condensed rendering
 *   /condense llm|heuristic   summarizer mode
 *   /condense model <p/id>    summarizer model (e.g. anthropic/claude-haiku-5-5)
 *   /condense backfill        summarize past tool calls on the current branch
 *   /condense clear           drop cached summaries for this session
 */

import type { ExtensionAPI, ExtensionContext, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Component, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface CondenseConfig {
	enabled: boolean;
	mode: "llm" | "heuristic";
	/** "provider/modelId"; falls back to the session model when unavailable. */
	model: string;
	/** Tools never condensed (interactive or already-compact renderers). Prefix match with trailing "*". */
	exclude: string[];
	/** Tools whose heuristic summary is good enough; no LLM call is made for them. */
	heuristicOnly: string[];
	/** Max concurrent summarizer requests. */
	concurrency: number;
}

const DEFAULT_CONFIG: CondenseConfig = {
	enabled: true,
	mode: "llm",
	model: "anthropic/claude-haiku-5-5",
	exclude: ["ask_user_question", "mcp__rpiv_ask_user_question__*", "subagent*", "mcp__subagents__*"],
	heuristicOnly: ["read", "edit", "write", "ls", "find", "grep"],
	concurrency: 2,
};

const baseDir = (() => {
	try {
		return join(getAgentDir(), "condense");
	} catch {
		return join(homedir(), ".pi", "agent", "condense");
	}
})();
const configPath = join(baseDir, "config.json");
const cacheDir = join(baseDir, "cache");

function loadConfig(): CondenseConfig {
	try {
		if (existsSync(configPath)) {
			return { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(configPath, "utf8")) };
		}
	} catch {
		/* fall through to defaults */
	}
	return { ...DEFAULT_CONFIG };
}

function saveConfig(config: CondenseConfig) {
	mkdirSync(baseDir, { recursive: true });
	writeFileSync(configPath, JSON.stringify(config, null, 2));
}

function matchesList(name: string, list: string[]): boolean {
	return list.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

function shortenPath(p: string): string {
	const home = homedir();
	if (p.startsWith(home)) return `~${p.slice(home.length)}`;
	return p;
}

function oneLine(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

function resultText(result: any): string {
	const content = result?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c: any) => c?.type === "text" && typeof c.text === "string")
		.map((c: any) => c.text)
		.join("\n");
}

function headTail(s: string, max: number): string {
	if (s.length <= max) return s;
	const half = Math.floor(max / 2);
	return `${s.slice(0, half)}\n… [${s.length - max} chars omitted] …\n${s.slice(-half)}`;
}

/** Short human label for a call's arguments. */
function describeArgs(toolName: string, args: any): string {
	if (!args || typeof args !== "object") return "";
	const pick = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : undefined);
	if (pick("command")) return oneLine(pick("command")!);
	if (pick("path")) {
		let s = shortenPath(pick("path")!);
		if (args.offset || args.limit) s += `:${args.offset ?? 1}${args.limit ? `+${args.limit}` : ""}`;
		if (pick("pattern")) s = `/${pick("pattern")}/ in ${s}`;
		return s;
	}
	if (pick("pattern")) return `/${pick("pattern")}/`;
	for (const k of ["query", "url", "q", "name", "task", "prompt", "tool", "action"]) {
		if (pick(k)) return oneLine(pick(k)!);
	}
	const firstString = Object.values(args).find((v) => typeof v === "string") as string | undefined;
	if (firstString) return oneLine(firstString);
	const json = JSON.stringify(args);
	return json === "{}" ? "" : json;
}

/** Cheap local summary used as fallback and for heuristic-only tools. */
function heuristicSummary(toolName: string, args: any, result: any, isError: boolean): string {
	const text = resultText(result).trim();
	const lines = text ? text.split("\n").filter((l) => l.trim()) : [];
	if (isError) return `error: ${oneLine(lines[0] ?? "failed")}`;
	switch (toolName) {
		case "read": {
			if (Array.isArray(result?.content) && result.content.some((c: any) => c?.type === "image")) return "image loaded";
			return `${text.split("\n").length} lines`;
		}
		case "edit": {
			const diff: string | undefined = result?.details?.diff;
			if (diff) {
				let add = 0;
				let del = 0;
				for (const l of diff.split("\n")) {
					if (l.startsWith("+") && !l.startsWith("+++")) add++;
					else if (l.startsWith("-") && !l.startsWith("---")) del++;
				}
				return `+${add} / -${del}`;
			}
			return "applied";
		}
		case "write":
			return `wrote ${typeof args?.content === "string" ? args.content.split("\n").length : "?"} lines`;
		case "ls":
			return `${lines.length} entries`;
		case "find":
			return `${lines.length} files`;
		case "grep":
			return `${lines.length} matches`;
	}
	if (lines.length === 0) return "no output";
	const exit = text.match(/exit code:? (\d+)/i);
	if (lines.length === 1) return oneLine(lines[0]);
	const last = oneLine(lines[lines.length - 1]);
	return `${lines.length} lines${exit ? `, exit ${exit[1]}` : ""} · ${last}`;
}

// ---------------------------------------------------------------------------
// Summarizer subagent
// ---------------------------------------------------------------------------

const SUMMARIZER_PROMPT = `You are a transcript condenser subagent inside a coding agent.
You receive ONE tool call (tool name, arguments) and its output.
Reply with a single line of at most 14 words describing the outcome.

Rules:
- State the result, not the action ("3 tests failed in auth.spec.ts", not "Ran the tests").
- Keep key facts: counts, errors, exit codes, versions, file or package names.
- If the output is an error, start with "error:".
- No preamble, quotes, markdown, or trailing period.`;

/** One terminal line, truncated to the available width (never wraps). */
class CompactLine implements Component {
	private line = "";
	set(line: string) {
		this.line = line;
	}
	render(width: number): string[] {
		return [truncateToWidth(this.line, Math.max(1, width))];
	}
	invalidate() {}
}

interface Job {
	toolCallId: string;
	toolName: string;
	args: unknown;
	output: string;
	isError: boolean;
}

export default function condense(pi: ExtensionAPI) {
	let config = loadConfig();
	let ctxRef: ExtensionContext | undefined;
	let sessionId: string | undefined;

	/** toolCallId -> LLM summary */
	let summaries = new Map<string, string>();
	const pending = new Set<string>();
	const queue: Job[] = [];
	let running = 0;
	let abort = new AbortController();
	let saveTimer: ReturnType<typeof setTimeout> | undefined;

	/** toolCallId -> invalidate() of the transcript row, so we can redraw when a summary lands. */
	const invalidators = new Map<string, () => void>();
	/** Components we created, so we never hand them to a wrapped renderer as `lastComponent`. */
	const ours = new WeakSet<Component>();

	// --- cache ----------------------------------------------------------------

	const cacheFile = () => (sessionId ? join(cacheDir, `${sessionId}.json`) : undefined);

	function loadCache() {
		summaries = new Map();
		const f = cacheFile();
		if (!f || !existsSync(f)) return;
		try {
			summaries = new Map(Object.entries(JSON.parse(readFileSync(f, "utf8"))));
		} catch {
			/* ignore corrupt cache */
		}
	}

	function scheduleSave() {
		if (saveTimer) return;
		saveTimer = setTimeout(() => {
			saveTimer = undefined;
			flushCache();
		}, 1000);
	}

	function flushCache() {
		const f = cacheFile();
		if (!f || summaries.size === 0) return;
		try {
			mkdirSync(cacheDir, { recursive: true });
			writeFileSync(f, JSON.stringify(Object.fromEntries(summaries)));
		} catch {
			/* best effort */
		}
	}

	// --- subagent ---------------------------------------------------------------

	function resolveModel(ctx: ExtensionContext) {
		const [provider, ...rest] = config.model.split("/");
		const preferred = provider && rest.length ? ctx.modelRegistry.find(provider, rest.join("/")) : undefined;
		if (preferred && ctx.modelRegistry.hasConfiguredAuth(preferred)) return preferred;
		return ctx.model;
	}

	async function runSubagent(job: Job): Promise<string | undefined> {
		const ctx = ctxRef;
		if (!ctx) return undefined;
		const model = resolveModel(ctx);
		if (!model) return undefined;

		const argsJson = headTail(JSON.stringify(job.args ?? {}, null, 0), 1500);
		const input = [
			`Tool: ${job.toolName}`,
			`Arguments: ${argsJson}`,
			`Status: ${job.isError ? "ERROR" : "ok"}`,
			"Output:",
			headTail(job.output || "(no output)", 6000),
		].join("\n");

		const stream = ctx.modelRegistry.streamSimple(
			model,
			{
				systemPrompt: SUMMARIZER_PROMPT,
				messages: [{ role: "user", content: [{ type: "text", text: input }], timestamp: Date.now() }],
			},
			{
				maxTokens: 400,
				cacheRetention: "none",
				signal: abort.signal,
				...(model.reasoning ? { reasoning: "minimal" as any } : {}),
			},
		);
		const msg = await stream.result();
		if (msg.stopReason === "error" || msg.stopReason === "aborted") return undefined;
		const text = msg.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map((c) => c.text)
			.join(" ");
		const line = oneLine(text).replace(/^["'`]|["'`]$/g, "").replace(/\.$/, "");
		return line || undefined;
	}

	function pump() {
		while (running < Math.max(1, config.concurrency) && queue.length > 0) {
			const job = queue.shift()!;
			running++;
			runSubagent(job)
				.then((summary) => {
					if (summary) {
						summaries.set(job.toolCallId, summary);
						scheduleSave();
					}
				})
				.catch(() => {
					/* keep heuristic summary */
				})
				.finally(() => {
					running--;
					pending.delete(job.toolCallId);
					invalidators.get(job.toolCallId)?.();
					pump();
				});
		}
	}

	function enqueue(job: Job) {
		if (!config.enabled || config.mode !== "llm") return;
		if (summaries.has(job.toolCallId) || pending.has(job.toolCallId)) return;
		if (matchesList(job.toolName, config.exclude) || matchesList(job.toolName, config.heuristicOnly)) return;
		// Output already fits on one short line: no need to ask anyone.
		const trimmed = job.output.trim();
		if (!trimmed.includes("\n") && trimmed.length <= 100) return;
		pending.add(job.toolCallId);
		queue.push(job);
		pump();
	}

	// --- lifecycle ----------------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		sessionId = ctx.sessionManager.getSessionId();
		abort = new AbortController();
		queue.length = 0;
		pending.clear();
		invalidators.clear();
		loadCache();
	});

	pi.on("session_shutdown", async () => {
		abort.abort();
		queue.length = 0;
		if (saveTimer) {
			clearTimeout(saveTimer);
			saveTimer = undefined;
		}
		flushCache();
	});

	pi.on("model_select", async (_event, ctx) => {
		ctxRef = ctx;
	});

	// Remember args per call so the job has them at tool end.
	const argsById = new Map<string, unknown>();
	pi.on("tool_execution_start", async (event: any) => {
		if (!event.parentToolCallId) argsById.set(event.toolCallId, event.args);
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		ctxRef = ctx;
		if (event.parentToolCallId) return;
		const args = argsById.get(event.toolCallId);
		argsById.delete(event.toolCallId);
		enqueue({
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			args,
			output: resultText(event.result),
			isError: event.isError,
		});
	});

	// --- rendering ------------------------------------------------------------------

	function compactText(existing: Component | undefined, line: string, pad: number): Component {
		const comp = existing && ours.has(existing) && existing instanceof CompactLine ? existing : new CompactLine();
		ours.add(comp);
		comp.set(" ".repeat(pad) + line);
		return comp;
	}

	function innerContext(context: any) {
		if (context.lastComponent && ours.has(context.lastComponent)) {
			return { ...context, lastComponent: undefined };
		}
		return context;
	}

	function genericExpandedResult(result: any, theme: Theme): Component {
		const out = resultText(result)
			.trim()
			.split("\n")
			.map((l) => theme.fg("toolOutput", l))
			.join("\n");
		return new Text(out ? `\n${out}` : "", 0, 0);
	}

	pi.registerToolRenderer((toolName, next) => {
		if (matchesList(toolName, config.exclude)) return next();
		const inner: ToolRenderers | undefined = next();
		const selfShell = inner?.renderShell === "self";

		return {
			renderShell: inner?.renderShell,

			renderCall(args: any, theme: Theme, context: any) {
				if (!config.enabled || context.expanded) {
					if (inner?.renderCall) return inner.renderCall(args, theme, innerContext(context));
					return compactText(
						context.lastComponent,
						`${theme.fg("toolTitle", theme.bold(toolName))} ${theme.fg("muted", JSON.stringify(args ?? {}))}`,
						0,
					);
				}
				invalidators.set(context.toolCallId, context.invalidate);
				const label = describeArgs(toolName, args);
				const title = toolName === "bash" ? "$" : toolName;
				const line = `${theme.fg("accent", "▸ ")}${theme.fg("toolTitle", theme.bold(title))}${label ? ` ${theme.fg("text", label)}` : ""}`;
				return compactText(context.lastComponent, line, selfShell ? context.outputPad : 0);
			},

			renderResult(result: any, options: any, theme: Theme, context: any) {
				if (!config.enabled || options.expanded) {
					if (inner?.renderResult) return inner.renderResult(result, options, theme, innerContext(context));
					return genericExpandedResult(result, theme);
				}
				invalidators.set(context.toolCallId, context.invalidate);
				const pad = selfShell ? context.outputPad : 0;
				const arrow = theme.fg("dim", "  ↳ ");
				const secs =
					typeof context.durationMs === "number" && context.durationMs >= 1000
						? theme.fg("dim", ` (${(context.durationMs / 1000).toFixed(1)}s)`)
						: "";

				if (options.isPartial) {
					return compactText(context.lastComponent, arrow + theme.fg("warning", "running…"), pad);
				}

				const llm = summaries.get(context.toolCallId);
				const isPending = pending.has(context.toolCallId);
				const summary = llm ?? heuristicSummary(toolName, context.args, result, context.isError);
				const color = context.isError ? "error" : llm ? "muted" : "dim";
				const line = arrow + theme.fg(color, summary) + secs + (isPending ? theme.fg("dim", " …") : "");
				return compactText(context.lastComponent, line, pad);
			},
		} as ToolRenderers;
	});

	// --- command ---------------------------------------------------------------------

	function backfill(ctx: ExtensionContext): number {
		const calls = new Map<string, { name: string; args: unknown }>();
		let queued = 0;
		for (const entry of ctx.sessionManager.getBranch() as any[]) {
			if (entry.type !== "message") continue;
			const msg = entry.message;
			if (msg?.role === "assistant" && Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (block?.type === "toolCall") calls.set(block.id, { name: block.name, args: block.arguments });
				}
			} else if (msg?.role === "toolResult") {
				const call = calls.get(msg.toolCallId);
				const before = pending.size;
				enqueue({
					toolCallId: msg.toolCallId,
					toolName: msg.toolName ?? call?.name ?? "tool",
					args: call?.args,
					output: resultText(msg),
					isError: !!msg.isError,
				});
				if (pending.size > before) queued++;
			}
		}
		return queued;
	}

	pi.registerCommand("condense", {
		description: "Condensed tool transcript: on|off|llm|heuristic|model <p/id>|backfill|clear",
		handler: async (rawArgs, ctx) => {
			ctxRef = ctx;
			const [cmd, ...rest] = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
			const notify = (msg: string, level: "info" | "warning" | "error" = "info") => {
				if (ctx.hasUI) ctx.ui.notify(msg, level);
			};

			switch (cmd) {
				case undefined:
				case "status": {
					const model = resolveModel(ctx);
					notify(
						`condense: ${config.enabled ? "on" : "off"} · mode ${config.mode} · summarizer ${
							model ? `${model.provider}/${model.id}` : "none"
						} · ${summaries.size} cached · ${pending.size} pending`,
					);
					return;
				}
				case "on":
				case "off":
					config.enabled = cmd === "on";
					break;
				case "llm":
				case "heuristic":
					config.mode = cmd;
					break;
				case "model":
					if (!rest[0]?.includes("/")) {
						notify("usage: /condense model <provider>/<modelId>", "warning");
						return;
					}
					config.model = rest[0];
					break;
				case "backfill": {
					if (config.mode !== "llm") {
						notify("backfill needs llm mode (/condense llm)", "warning");
						return;
					}
					notify(`condense: summarizing ${backfill(ctx)} past tool calls…`);
					return;
				}
				case "clear":
					summaries.clear();
					flushCache();
					{
						const f = cacheFile();
						if (f && existsSync(f)) writeFileSync(f, "{}");
					}
					notify("condense: cache cleared");
					return;
				default:
					notify(`unknown option "${cmd}"`, "warning");
					return;
			}
			saveConfig(config);
			for (const inv of invalidators.values()) inv();
			notify(`condense: ${config.enabled ? "on" : "off"} · mode ${config.mode} · model ${config.model}`);
		},
	});
}
