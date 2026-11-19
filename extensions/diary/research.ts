import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";

export async function sessionFiles(root: string): Promise<string[]> {
	const files: string[] = [];
	for (const entry of await readdir(root, { withFileTypes: true })) {
		const path = join(root, entry.name);
		if (entry.isDirectory()) files.push(...await sessionFiles(path));
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
	}
	return files.sort();
}

export function entryTime(entry: any): number {
	return typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number(entry.message?.timestamp ?? entry.timestamp);
}

function text(content: any): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(block => {
		if (block.type === "text") return block.text;
		if (block.type === "toolCall") return `TOOL ${block.name} ${JSON.stringify(block.arguments)}`;
		return ""; // Do not send thinking blocks, images, or system prompts.
	}).filter(Boolean).join("\n");
}

export function evidence(entry: any): string {
	if (entry.type === "message") {
		const message = entry.message;
		if (message?.role === "bashExecution") return `bashExecution exit=${message.exitCode ?? "unknown"} cancelled=${!!message.cancelled} truncated=${!!message.truncated}: ${message.command}\n${message.output ?? ""}`;
		if (!["user", "assistant", "toolResult", "custom"].includes(message?.role)) return "";
		return `${message.role}${message.toolName ? `:${message.toolName}` : ""}${message.isError ? " ERROR" : ""}${message.stopReason ? ` stop=${message.stopReason}` : ""}: ${text(message.content)}`;
	}
	if (entry.type === "custom_message") return `extension message (${entry.customType ?? "unknown"}; claims require verification): ${text(entry.content)}`;
	if (entry.type === "compaction" || entry.type === "branch_summary") return `${entry.type} (may describe older work; not proof of completion in this window): ${entry.summary ?? ""}`;
	return "";
}

export interface Coverage { file: string; session: string; cwd: string; records: number; malformed: number; shortened: number }

/** Stream all recorded branches; include only timestamps inside the fixed window. */
export async function scanSession(file: string, start: number, end: number, signal: AbortSignal, consume: (chunk: string) => Promise<void>): Promise<Coverage> {
	const coverage: Coverage = { file, session: "unknown", cwd: "unknown", records: 0, malformed: 0, shortened: 0 };
	const input = createReadStream(file, { encoding: "utf8", signal });
	const lines = createInterface({ input, crlfDelay: Infinity });
	let chunk = "";
	try {
		for await (const line of lines) {
			signal.throwIfAborted();
			if (!line.trim()) continue;
			let entry: any;
			try { entry = JSON.parse(line); } catch { coverage.malformed++; continue; }
			if (entry.type === "session") { coverage.session = String(entry.id); coverage.cwd = String(entry.cwd); continue; }
			const time = entryTime(entry);
			if (!Number.isFinite(time) || time < start || time > end) continue;
			let body = evidence(entry);
			if (!body) continue;
			coverage.records++;
			if (body.length > 12000) {
				body = `${body.slice(0, 6000)}\n[record middle omitted]\n${body.slice(-6000)}`;
				coverage.shortened++;
			}
			const record = `[${new Date(time).toISOString()} entry=${entry.id ?? "?"} parent=${entry.parentId ?? "root"}] ${body}\n`;
			if (chunk.length + record.length > 16000 && chunk) { await consume(chunk); chunk = ""; }
			chunk += record;
		}
		if (chunk) await consume(chunk);
	} finally { lines.close(); input.destroy(); }
	return coverage;
}

export function groupNotes(notes: string[], limit = 24000): string[][] {
	const groups: string[][] = [];
	let current: string[] = [], size = 0;
	for (const note of notes) {
		if (size + note.length > limit && current.length) { groups.push(current); current = []; size = 0; }
		current.push(note); size += note.length;
	}
	if (current.length) groups.push(current);
	return groups;
}
