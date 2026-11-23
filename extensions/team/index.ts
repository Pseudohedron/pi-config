import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Team extension: Memory Manager store, brief template, and a warn-only delegation check.
 * Memory file: <cwd>/.pi/team-memory.md (append-only; timestamped backup before each write).
 */

const KINDS = ["decision", "lesson", "preference", "context", "gotcha"] as const;
const MAX_BACKUPS = 10;
const INJECT_ENTRIES = 12;
const INJECT_CHARS = 4000;

const BRIEF_TEMPLATE = `## Brief
**Goal:** <one sentence>
**Done when:** <verifiable success criteria: tests pass, renders checked, files exist, ...>
**Scope / non-goals:** <what is in and out>
**Constraints & policies:** <licences, fail-closed rules, tool rules (edit/write only, no shell redirection), backups of gitignored docs>
**Stop conditions:** <when to stop and report instead of improvising>
**Likely questions (pre-decided):** <Q -> A>
**Files / context:** <paths, prior findings, memory recalled below>
**Child tools:** <confirm the agent has the tools this needs (shell? write?)>
**Return:** <outcome, evidence, unverified items, risks, decisions needed>`;

interface Entry { head: string; body: string; text: string }

function memPaths(cwd: string) {
	const dir = join(cwd, ".pi");
	return { dir, file: join(dir, "team-memory.md"), backups: join(dir, "team-memory.backups") };
}

function readEntries(cwd: string): Entry[] {
	const { file } = memPaths(cwd);
	if (!existsSync(file)) return [];
	const raw = readFileSync(file, "utf8");
	return raw.split(/^## /m).slice(1).map(chunk => {
		const nl = chunk.indexOf("\n");
		const head = (nl < 0 ? chunk : chunk.slice(0, nl)).trim();
		const body = nl < 0 ? "" : chunk.slice(nl + 1).trim();
		return { head, body, text: `## ${head}\n${body}` };
	});
}

function backup(cwd: string) {
	const { file, backups } = memPaths(cwd);
	if (!existsSync(file)) return;
	mkdirSync(backups, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	copyFileSync(file, join(backups, `${stamp}.md`));
	const old = readdirSync(backups).filter(f => f.endsWith(".md")).sort();
	for (const f of old.slice(0, Math.max(0, old.length - MAX_BACKUPS))) unlinkSync(join(backups, f));
}

function appendEntry(cwd: string, kind: string, title: string, body: string): string {
	const { dir, file } = memPaths(cwd);
	mkdirSync(dir, { recursive: true });
	const existing = readEntries(cwd);
	const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
	if (existing.some(e => norm(e.head).endsWith(norm(title)) && norm(e.body) === norm(body))) return "duplicate: not written";
	backup(cwd);
	const date = new Date().toISOString().slice(0, 10);
	const block = `${existsSync(file) ? "\n" : "# Team memory (append-only; see team extension)\n\n"}## ${date} [${kind}] ${title.trim()}\n${body.trim()}\n`;
	appendFileSync(file, block, "utf8");
	return `saved: ${date} [${kind}] ${title.trim()}`;
}

function score(e: Entry, terms: string[]): number {
	const hay = e.text.toLowerCase();
	let s = 0;
	for (const t of terms) if (hay.includes(t)) s += e.head.toLowerCase().includes(t) ? 3 : 1;
	return s;
}

function recall(cwd: string, query: string, limit: number): string {
	const entries = readEntries(cwd);
	if (!entries.length) return "No team memory yet for this project.";
	const terms = query.toLowerCase().split(/\W+/).filter(t => t.length > 2);
	const picked = terms.length
		? entries.map((e, i) => ({ e, i, s: score(e, terms) })).filter(x => x.s > 0).sort((a, b) => b.s - a.s || b.i - a.i).slice(0, limit).map(x => x.e)
		: entries.slice(-limit);
	return picked.length ? picked.map(e => e.text).join("\n\n") : "No matching memory entries.";
}

const DONE_RE = /(done[ -]?when|done[ -]?criteria|success criteria|acceptance|definition of done|must (pass|return)|verify|verified)/i;

export default function team(pi: ExtensionAPI) {
	const warned = new Set<string>();

	pi.registerTool({
		name: "team_memory_recall",
		label: "Team memory recall",
		description: "Search the project's team memory (.pi/team-memory.md) for past decisions, lessons, preferences and gotchas. Empty query returns the most recent entries.",
		promptSnippet: "Recall past project decisions, lessons and gotchas from team memory",
		promptGuidelines: ["Use team_memory_recall before briefing a subagent or starting work that may repeat an earlier decision or mistake."],
		parameters: Type.Object({
			query: Type.Optional(Type.String({ description: "Keywords; empty returns recent entries" })),
			limit: Type.Optional(Type.Number({ description: "Max entries (default 8)" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const text = recall(ctx.cwd, params.query ?? "", Math.min(Math.max(params.limit ?? 8, 1), 30));
			return { content: [{ type: "text", text }], details: {} };
		},
	});

	pi.registerTool({
		name: "team_memory_append",
		label: "Team memory append",
		description: "Append one durable entry (decision, lesson, preference, context or gotcha) to the project's team memory. Append-only; a timestamped backup is made first; exact duplicates are skipped.",
		promptSnippet: "Save a durable decision, lesson or gotcha to project team memory",
		promptGuidelines: ["Use team_memory_append only for durable facts worth remembering across sessions (decisions, user preferences, gotchas), not for task progress."],
		parameters: Type.Object({
			kind: Type.Union(KINDS.map(k => Type.Literal(k))),
			title: Type.String({ description: "Short headline" }),
			body: Type.String({ description: "The fact, why it matters, and when it applies" }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const msg = appendEntry(ctx.cwd, params.kind, params.title, params.body);
			return { content: [{ type: "text", text: msg }], details: {} };
		},
	});

	pi.registerTool({
		name: "team_brief",
		label: "Team brief",
		description: "Return the standard subagent brief template, plus memory entries relevant to the given goal.",
		promptSnippet: "Get the subagent brief template with relevant memory pre-filled",
		promptGuidelines: ["Use team_brief before delegating non-trivial work so the brief has done-when criteria, constraints and stop conditions."],
		parameters: Type.Object({ goal: Type.String({ description: "What the delegated work should achieve" }) }),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const mem = recall(ctx.cwd, params.goal, 5);
			return { content: [{ type: "text", text: `${BRIEF_TEMPLATE}\n\n### Relevant memory\n${mem}` }], details: {} };
		},
	});

	// Inject recent memory into the system prompt each turn (stable text -> cache friendly).
	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return;
		const entries = readEntries(ctx.cwd);
		if (!entries.length) return;
		let text = entries.slice(-INJECT_ENTRIES).map(e => e.text).join("\n\n");
		if (text.length > INJECT_CHARS) text = text.slice(text.length - INJECT_CHARS);
		return {
			systemPrompt: `${event.systemPrompt}\n\n<team_memory source=".pi/team-memory.md">\nRecent durable project notes. Use team_memory_recall for more.\n${text}\n</team_memory>`,
		};
	});

	// Warn-only delegation check: flag subagent launches with no success criteria.
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "subagent") return;
		const input = event.input as Record<string, unknown>;
		if (input.action && input.action !== "run") return;
		const blob = JSON.stringify(input);
		if (blob.length > 400 && DONE_RE.test(blob)) return;
		if (blob.length <= 400 && !input.task && !input.workflow) return;
		warned.add(event.toolCallId);
		if (ctx.hasUI) ctx.ui.notify("team: subagent launch has no done-when / success criteria in its brief.", "warning");
	});
	pi.on("tool_result", async (event) => {
		if (event.toolName !== "subagent" || !warned.delete(event.toolCallId)) return;
		return {
			content: [...event.content, { type: "text", text: "\n[team] Warning: this launch's brief had no explicit done-when criteria. Verify the result against your own success criteria before accepting it; use team_brief for the template." }],
		};
	});

	pi.registerCommand("brief", {
		description: "Show the subagent brief template: /brief [goal] (adds relevant memory)",
		handler: async (args, ctx) => {
			const mem = args.trim() ? `\n\n### Relevant memory\n${recall(ctx.cwd, args, 5)}` : "";
			ctx.ui.notify(BRIEF_TEMPLATE + mem, "info");
		},
	});

	pi.registerCommand("memory", {
		description: "Team memory: /memory [query] | add <kind> <title> :: <body> | path",
		handler: async (args, ctx) => {
			const raw = args.trim();
			if (raw === "path") { ctx.ui.notify(memPaths(ctx.cwd).file, "info"); return; }
			if (raw.startsWith("add ")) {
				const m = /^add\s+(\w+)\s+(.+?)\s*::\s*([\s\S]+)$/.exec(raw);
				if (!m || !(KINDS as readonly string[]).includes(m[1])) {
					ctx.ui.notify(`Usage: /memory add <${KINDS.join("|")}> <title> :: <body>`, "warning");
					return;
				}
				ctx.ui.notify(appendEntry(ctx.cwd, m[1], m[2], m[3]), "info");
				return;
			}
			ctx.ui.notify(recall(ctx.cwd, raw, 10), "info");
		},
	});

	pi.registerCommand("team", {
		description: "Show team roster guidance and memory stats",
		handler: async (_args, ctx) => {
			const n = readEntries(ctx.cwd).length;
			ctx.ui.notify(
				[
					"Team roster: chief > lead > worker | scout | researcher | reviewer | asset-reviewer | memory | doc-writer | operator",
					`Memory: ${n} entries at ${memPaths(ctx.cwd).file}`,
					"Commands: /brief [goal] · /memory [query|add|path] · /subagents-status for runs",
				].join("\n"),
				"info",
			);
		},
	});
}
