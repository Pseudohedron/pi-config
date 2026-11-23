import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const REGISTER_EVENT = "pi-subagents:inspector-register:v1";

interface Launch { executable: string; argv: string[] }
interface Context { cwd: string; env: NodeJS.ProcessEnv; target: { runId: string; status: { cwd?: string } } }

function reply(text: string, isError = false) {
	return { content: [{ type: "text" as const, text }], details: { mode: "management", results: [] }, ...(isError ? { isError: true } : {}) };
}

const plugin = {
	name: "windows-terminal",
	available: (ctx: Context) => process.platform === "win32" && Boolean(ctx.env.WT_SESSION),
	owns: () => false,
	async open(ctx: Context, launch: Launch, params: { focus?: boolean }) {
		const args = ["-w", "0", "split-pane", "-V", "-d", ctx.target.status.cwd ?? ctx.cwd, "--", launch.executable, ...launch.argv];
		if (params.focus !== true) args.push(";", "move-focus", "left");
		try {
			const child = spawn("wt.exe", args, { detached: true, stdio: "ignore", windowsHide: true });
			child.on("error", () => {});
			child.unref();
			return reply(`Opened read-only inspector in a Windows Terminal split pane for run ${ctx.target.runId}. Close the pane to dismiss it; the run keeps going.`);
		} catch (cause) {
			return reply(`Windows Terminal inspector error: ${cause instanceof Error ? cause.message : String(cause)}`, true);
		}
	},
};

export default function wtInspector(pi: ExtensionAPI) {
	let registration: { dispose(): void } | undefined;
	pi.on("session_start", () => {
		registration?.dispose();
		const request: { version: 1; plugin: typeof plugin; result?: { ok: true; registration: { dispose(): void } } | { ok: false; error: Error } } = { version: 1, plugin };
		pi.events.emit(REGISTER_EVENT, request);
		if (request.result?.ok) registration = request.result.registration;
	});
	pi.on("session_shutdown", () => registration?.dispose());
}
