import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export function parseInterval(text: string): number {
	const match = /^(\d+(?:\.\d+)?)(s|m|h|d)$/i.exec(text);
	const ms = match ? Number(match[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2].toLowerCase()]!) : NaN;
	if (!Number.isFinite(ms) || ms < 10000 || ms > 30 * 86400000) throw new Error("Interval must be 10s–30d (examples: 30s, 5m, 1.5h).");
	return ms;
}

interface Job { id: number; prompt: string; interval: number; next: number; runs: number }

export default function loop(pi: ExtensionAPI) {
	const jobs = new Map<number, Job>();
	let nextId = 1;
	let timer: ReturnType<typeof setInterval> | undefined;
	let context: ExtensionContext | undefined;
	let dispatching = false;

	function status() {
		context?.ui.setStatus("loop", jobs.size ? `loop: ${jobs.size} scheduled` : undefined);
	}
	function cleanup() {
		if (timer) clearInterval(timer);
		timer = undefined;
		jobs.clear();
		status();
		context = undefined;
		dispatching = false;
	}
	pi.on("session_shutdown", cleanup);
	pi.on("session_start", (_event, ctx) => { cleanup(); context = ctx; });
	// Clear the dispatch reservation only after all automatic continuations finish.
	pi.on("agent_settled", (_event, ctx) => { context = ctx; dispatching = false; });

	pi.registerCommand("loop", {
		description: "Repeat a prompt: /loop <10s|5m|1h> <prompt> | list | stop <id|all>",
		handler: async (args, ctx) => {
			context = ctx;
			const raw = args.trim();
			if (!raw || raw === "help") {
				ctx.ui.notify("/loop 10m <prompt> · /loop list · /loop stop <id|all>\nFirst run after interval; busy runs coalesce; schedules are session-only.", "info");
				return;
			}
			if (raw === "list") {
				ctx.ui.notify([...jobs.values()].map(j => `#${j.id}: every ${j.interval / 1000}s · ${j.runs} dispatched · next ${new Date(j.next).toLocaleTimeString()} · ${j.prompt}`).join("\n") || "No loops scheduled.", "info");
				return;
			}
			if (raw.startsWith("stop ")) {
				const id = raw.slice(5).trim();
				const removed = id === "all" ? (jobs.clear(), true) : jobs.delete(Number(id));
				if (!jobs.size && timer) { clearInterval(timer); timer = undefined; }
				status();
				ctx.ui.notify(removed ? "Schedule stopped. Any already-started run continues." : "Unknown loop ID.", removed ? "info" : "warning");
				return;
			}
			try {
				const match = /^(\S+)\s+([\s\S]+)$/.exec(raw);
				if (!match) throw new Error("Usage: /loop 10m <prompt>");
				const interval = parseInterval(match[1]);
				if (jobs.size >= 20) throw new Error("Maximum 20 loops per session.");
				const job: Job = { id: nextId++, prompt: match[2].trim(), interval, next: Date.now() + interval, runs: 0 };
				jobs.set(job.id, job);
				if (!timer) {
					timer = setInterval(() => {
						const current = context;
						if (!current || dispatching || !current.isIdle() || current.hasPendingMessages()) return;
						const due = [...jobs.values()].filter(j => j.next <= Date.now()).sort((a, b) => a.next - b.next)[0];
						if (!due) return;
						dispatching = true;
						due.next = Date.now() + due.interval;
						try {
							// Literal prompts: never recursively dispatch slash commands or templates.
							pi.sendUserMessage(`[Scheduled loop #${due.id}]\n${due.prompt}`, { deliverAs: "followUp", expandPromptTemplates: false });
							due.runs++;
						} catch (error) {
							dispatching = false;
							jobs.delete(due.id);
							status();
							current.ui.notify(`Loop #${due.id} stopped: ${String(error)}`, "error");
						}
					}, 1000);
					timer.unref?.();
				}
				status();
				ctx.ui.notify(`Loop #${job.id} scheduled; first run ${new Date(job.next).toLocaleTimeString()}.`, "info");
			} catch (error) { ctx.ui.notify(String(error), "error"); }
		},
	});
}
