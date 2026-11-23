/**
 * usage-bar — subscription usage limits and DeepSeek API balance in pi's footer.
 *
 *   Claude 5h 32% 2h41m · wk 29% 4d │ GPT 5h 2% 1h33m · wk 0% 7d
 *
 * Unlike pi-claude-subscription-connector's line (active provider only), this shows
 * every signed-in subscription and configured DeepSeek account regardless of the selected model.
 * DeepSeek shows remaining credit, not a fabricated percentage or reset window.
 *
 * Sources
 *   DeepSeek  pi's `deepseek` API key → api.deepseek.com/user/balance
 *             Footer: total remaining by currency; /usage: grants, top-ups, availability.
 *   Claude  pi's anthropic OAuth token → api.anthropic.com/api/oauth/usage
 *   GPT     chatgpt.com/backend-api/wham/usage, trying tokens in order:
 *             1. pi `openai-codex` OAuth credential
 *             2. pi `openai` OAuth credential (the newer "Sign in with ChatGPT" direct
 *                token is usually rejected here — falls through)
 *             3. Codex CLI's ~/.codex/auth.json (read-only; never refreshed or written)
 *
 * Percentages are capacity USED. Each provider segment is colored by its worst window:
 * green < 70%, yellow 70–89%, red ≥ 90%. Text after each % is time until that window resets.
 *
 * Refresh: session start, every 5 min, and /usage. Claude's 5h/wk also update live from
 * the rate-limit headers on every Claude response (no extra request); GPT re-polls after
 * GPT responses (≥30s apart). DeepSeek re-polls after completed DeepSeek messages
 * (≥30s apart), so the balance query happens after generation is billed.
 * HTTP 429 from a usage endpoint backs off (retry-after or 2 min).
 *
 * Commands
 *   /usage           refresh now and show a detailed breakdown
 *   /usage resets    toggle reset countdowns in the footer
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";

const STATUS_KEY = "0-usage-bar"; // footer sorts statuses by key; "0" renders first
const ANTHROPIC_URL = "https://api.anthropic.com/api/oauth/usage";
const OPENAI_URL = "https://chatgpt.com/backend-api/wham/usage";
const DEEPSEEK_URL = "https://api.deepseek.com/user/balance";
const CODEX_AUTH = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
const IDLE_REFRESH_MS = 5 * 60_000;
const MIN_POLL_MS = 30_000;
const TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// Types & parsing
// ---------------------------------------------------------------------------

interface Window {
	label: string;
	percent: number;
	resetsAt?: number; // epoch ms
}

const PROVIDERS = ["claude", "gpt", "deepseek"] as const;
type ProviderId = (typeof PROVIDERS)[number];

interface BalanceInfo {
	currency: "USD" | "CNY";
	total: string;
	granted?: string;
	toppedUp?: string;
}

interface DeepSeekBalance {
	isAvailable: boolean;
	balances: BalanceInfo[];
}

interface ProviderState {
	name: string;
	windows: Window[];
	balance?: DeepSeekBalance;
	plan?: string;
	source?: string;
	error?: "login" | "fetch";
	errorDetail?: string;
	lastPollMs?: number;
	backoffUntil?: number; // set on HTTP 429
	inFlight?: Promise<void>;
}

const isRecord = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const dateMs = (v: unknown) => {
	if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
	if (typeof v === "string") {
		const t = Date.parse(v);
		return Number.isNaN(t) ? undefined : t;
	}
	return undefined;
};

function windowLabel(seconds: number): string {
	if (seconds === 604_800) return "wk";
	if (seconds % 86_400 === 0) return `${seconds / 86_400}d`;
	if (seconds % 3_600 === 0) return `${seconds / 3_600}h`;
	if (seconds % 60 === 0) return `${seconds / 60}m`;
	return `${seconds}s`;
}

export function parseAnthropic(json: unknown): Window[] {
	if (!isRecord(json)) return [];
	const out: Window[] = [];
	if (Array.isArray(json.limits)) {
		for (const l of json.limits) {
			if (!isRecord(l)) continue;
			const percent = num(l.percent);
			if (percent === undefined) continue;
			let label = l.kind === "session" ? "5h" : l.kind === "weekly_all" ? "wk" : "";
			if (!label && l.kind === "weekly_scoped") {
				const name = l.scope?.model?.display_name;
				label = typeof name === "string" && name ? name.toLowerCase() : "model wk";
			}
			out.push({ label: label || String(l.kind ?? "limit"), percent: Math.round(percent), resetsAt: dateMs(l.resets_at) });
		}
		if (out.length) return out;
	}
	for (const [key, label] of [
		["five_hour", "5h"],
		["seven_day", "wk"],
		["seven_day_opus", "opus"],
		["seven_day_sonnet", "sonnet"],
	] as const) {
		const b = json[key];
		const percent = isRecord(b) ? num(b.utilization) : undefined;
		if (percent !== undefined) out.push({ label, percent: Math.round(percent), resetsAt: dateMs(b.resets_at) });
	}
	return out;
}

/** Claude responses carry live utilization: anthropic-ratelimit-unified-{5h,7d}-{utilization,reset}. */
export function parseAnthropicHeaders(headers: Record<string, string | undefined>): Window[] {
	const out: Window[] = [];
	for (const [key, label] of [
		["5h", "5h"],
		["7d", "wk"],
	] as const) {
		const raw = headers[`anthropic-ratelimit-unified-${key}-utilization`];
		const util = Number(raw);
		if (raw === undefined || !Number.isFinite(util)) continue;
		const reset = Number(headers[`anthropic-ratelimit-unified-${key}-reset`]);
		out.push({ label, percent: Math.round(util * 100), resetsAt: reset > 0 ? reset * 1000 : undefined });
	}
	return out;
}

export function parseOpenAI(json: unknown): { windows: Window[]; plan?: string } {
	if (!isRecord(json)) return { windows: [] };
	const out: Window[] = [];
	const addFrom = (rl: unknown, prefix = "") => {
		if (!isRecord(rl)) return;
		for (const key of ["primary_window", "secondary_window"]) {
			const w = rl[key];
			if (!isRecord(w)) continue;
			const percent = num(w.used_percent);
			const secs = num(w.limit_window_seconds);
			if (percent === undefined || !secs) continue;
			const resetsAt =
				dateMs(w.reset_at) ?? (num(w.reset_after_seconds) !== undefined ? Date.now() + w.reset_after_seconds * 1000 : undefined);
			out.push({ label: prefix + windowLabel(secs), percent: Math.round(percent), resetsAt });
		}
	};
	addFrom(json.rate_limit);
	if (Array.isArray(json.additional_rate_limits)) {
		for (const extra of json.additional_rate_limits) {
			if (!isRecord(extra)) continue;
			const name = extra.limit_name ?? extra.metered_feature;
			addFrom(extra.rate_limit, typeof name === "string" ? `${name} ` : "");
		}
	}
	return { windows: out, plan: typeof json.plan_type === "string" ? json.plan_type : undefined };
}

/** Preserve decimal strings so tiny balances do not round down to a misleading zero. */
export function parseDeepSeek(json: unknown): DeepSeekBalance | undefined {
	if (!isRecord(json) || typeof json.is_available !== "boolean" || !Array.isArray(json.balance_infos)) return undefined;
	const amount = (v: unknown): string | undefined =>
		typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v) && Number.isFinite(Number(v)) ? v : undefined;
	const balances: BalanceInfo[] = [];
	for (const b of json.balance_infos) {
		if (!isRecord(b) || (b.currency !== "USD" && b.currency !== "CNY")) continue;
		const total = amount(b.total_balance);
		if (total === undefined) continue;
		balances.push({ currency: b.currency, total, granted: amount(b.granted_balance), toppedUp: amount(b.topped_up_balance) });
	}
	if (json.balance_infos.length && !balances.length) return undefined;
	return { isAvailable: json.is_available, balances };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function countdown(resetsAt: number | undefined, now = Date.now()): string {
	if (resetsAt === undefined) return "";
	const mins = Math.max(0, Math.round((resetsAt - now) / 60_000));
	if (mins < 60) return `${mins}m`;
	const h = Math.floor(mins / 60);
	if (h < 24) return `${h}h${String(mins % 60).padStart(2, "0")}m`;
	return `${Math.round(h / 24)}d`;
}

function colorFor(windows: Window[]): string {
	const max = windows.reduce((m, w) => Math.max(m, w.percent), 0);
	return max >= 90 ? "error" : max >= 70 ? "warning" : "success";
}

// ---------------------------------------------------------------------------
// Token sources
// ---------------------------------------------------------------------------

interface Registry {
	isUsingOAuth(model: { provider: string }): boolean;
	getApiKeyForProvider(provider: string): Promise<string | undefined>;
}

function jwtClaims(token: string): Record<string, any> | undefined {
	try {
		const parts = token.split(".");
		return parts.length === 3 ? JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) : undefined;
	} catch {
		return undefined;
	}
}

interface OpenAICandidate {
	source: string;
	token: string;
	accountId?: string;
}

async function openAICandidates(reg: Registry): Promise<OpenAICandidate[]> {
	const out: OpenAICandidate[] = [];
	for (const provider of ["openai-codex", "openai"]) {
		try {
			if (!reg.isUsingOAuth({ provider })) continue;
			const token = await reg.getApiKeyForProvider(provider);
			if (!token) continue;
			const id = jwtClaims(token)?.["https://api.openai.com/auth"]?.chatgpt_account_id;
			out.push({ source: `pi ${provider}`, token, accountId: typeof id === "string" ? id : undefined });
		} catch {
			// provider unknown to this pi build — skip
		}
	}
	try {
		if (existsSync(CODEX_AUTH)) {
			const tokens = JSON.parse(readFileSync(CODEX_AUTH, "utf8"))?.tokens;
			if (typeof tokens?.access_token === "string") {
				out.push({ source: "codex cli", token: tokens.access_token, accountId: tokens.account_id });
			}
		}
	} catch {
		// unreadable codex auth — skip
	}
	return out;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function usageBar(pi: ExtensionAPI) {
	const state: Record<ProviderId, ProviderState> = {
		claude: { name: "Claude", windows: [] },
		gpt: { name: "GPT", windows: [] },
		deepseek: { name: "DeepSeek", windows: [] },
	};
	const enabled: Record<ProviderId, boolean> = { claude: false, gpt: false, deepseek: false };
	let showResets = true;
	let ctxRef: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let preferredOpenAISource: string | undefined;

	const reg = () => ctxRef?.modelRegistry as unknown as Registry;

	function render() {
		const ctx = ctxRef;
		if (!ctx?.hasUI) return;
		const theme = ctx.ui.theme;
		const segs: string[] = [];
		for (const id of PROVIDERS) {
			if (!enabled[id]) continue;
			const s = state[id];
			const name = theme.fg("muted", s.name);
			if (s.balance) {
				const body = s.balance.balances.map((b) => `${b.currency} ${b.total}`).join(" · ");
				const available = s.balance.isAvailable;
				const text = `${body ? `${body} left` : "balance unavailable"}${available ? "" : " · insufficient balance"}`;
				const stale = s.error ? theme.fg("warning", " (stale)") : "";
				segs.push(`${name} ${theme.fg(available ? "success" : "error", text)}${stale}`);
				continue;
			}
			if (s.error === "login" && !s.windows.length) {
				segs.push(`${name} ${theme.fg("warning", "login needed")}`);
				continue;
			}
			if (!s.windows.length) {
				segs.push(`${name} ${theme.fg(s.error ? "warning" : "dim", s.error ? "n/a" : "…")}`);
				continue;
			}
			const body = s.windows
				.map((w) => {
					const r = showResets ? countdown(w.resetsAt) : "";
					return `${w.label} ${w.percent}%${r ? theme.fg("dim", ` ${r}`) : ""}`;
				})
				.join(theme.fg("dim", " · "));
			const stale = s.error ? theme.fg("warning", " (stale)") : "";
			segs.push(`${name} ${theme.fg(colorFor(s.windows), body)}${stale}`);
		}
		ctx.ui.setStatus(STATUS_KEY, segs.length ? segs.join(theme.fg("dim", " │ ")) : undefined);
	}

	async function getJson(
		url: string,
		headers: Record<string, string>,
		s: ProviderState,
	): Promise<{ status: number; json?: unknown }> {
		const res = await fetch(url, { headers: { "User-Agent": "pi-usage-bar", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (res.status === 429) {
			const retry = Number(res.headers.get("retry-after"));
			s.backoffUntil = Date.now() + (Number.isFinite(retry) && retry > 0 ? retry * 1000 : 2 * 60_000);
		}
		return { status: res.status, json: res.ok ? await res.json() : undefined };
	}

	async function pollClaude(s: ProviderState) {
		const token = await reg().getApiKeyForProvider("anthropic");
		if (!token) return void (s.error = "login");
		const { status, json } = await getJson(
			ANTHROPIC_URL,
			{ authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
			s,
		);
		if (status === 401 || status === 403) return void (s.error = "login");
		const windows = json ? parseAnthropic(json) : [];
		if (!windows.length) {
			s.error = "fetch";
			s.errorDetail = `HTTP ${status}`;
			return;
		}
		s.windows = windows;
		s.source = "pi anthropic";
		s.error = s.errorDetail = undefined;
	}

	async function pollGPT(s: ProviderState) {
		const candidates = await openAICandidates(reg());
		if (preferredOpenAISource) candidates.sort((a, b) => Number(b.source === preferredOpenAISource) - Number(a.source === preferredOpenAISource));
		if (!candidates.length) return void (s.error = "login");
		const failures: string[] = [];
		for (const c of candidates) {
			try {
				const headers: Record<string, string> = { authorization: `Bearer ${c.token}` };
				if (c.accountId) headers["chatgpt-account-id"] = c.accountId;
				const { status, json } = await getJson(OPENAI_URL, headers, s);
				const parsed = json ? parseOpenAI(json) : { windows: [] };
				if (parsed.windows.length) {
					s.windows = parsed.windows;
					s.plan = parsed.plan;
					s.source = preferredOpenAISource = c.source;
					s.error = s.errorDetail = undefined;
					return;
				}
				failures.push(`${c.source}: HTTP ${status}`);
			} catch (e) {
				failures.push(`${c.source}: ${(e as Error).message}`);
			}
		}
		s.error = failures.every((f) => /HTTP 40[13]/.test(f)) ? "login" : "fetch";
		s.errorDetail = failures.join("; ");
	}

	async function pollDeepSeek(s: ProviderState) {
		const token = await reg().getApiKeyForProvider("deepseek");
		if (!token) return void (s.error = "login");
		const { status, json } = await getJson(DEEPSEEK_URL, { authorization: `Bearer ${token}` }, s);
		if (status === 401 || status === 403) {
			s.error = "login";
			s.errorDetail = `HTTP ${status}`;
			return;
		}
		const balance = parseDeepSeek(json);
		if (!balance) {
			s.error = "fetch";
			s.errorDetail = status === 200 ? "Invalid balance response" : `HTTP ${status}`;
			return;
		}
		s.balance = balance;
		s.source = "pi deepseek";
		s.error = s.errorDetail = undefined;
	}

	function poll(id: ProviderId, force = false): Promise<void> {
		const s = state[id];
		if (!enabled[id]) return Promise.resolve();
		if (s.inFlight) return s.inFlight;
		if (s.backoffUntil && Date.now() < s.backoffUntil) return Promise.resolve();
		if (!force && s.lastPollMs && Date.now() - s.lastPollMs < MIN_POLL_MS) return Promise.resolve();
		s.lastPollMs = Date.now();
		s.inFlight = (async () => {
			try {
				await (id === "claude" ? pollClaude(s) : id === "gpt" ? pollGPT(s) : pollDeepSeek(s));
			} catch (e) {
				s.error = "fetch";
				s.errorDetail = (e as Error).message;
			} finally {
				s.inFlight = undefined;
				render();
			}
		})();
		return s.inFlight;
	}

	async function detectProviders() {
		const r = reg();
		if (!r) return;
		const oauth = (p: string) => {
			try {
				return r.isUsingOAuth({ provider: p });
			} catch {
				return false;
			}
		};
		enabled.claude = oauth("anthropic");
		enabled.gpt = oauth("openai") || oauth("openai-codex") || existsSync(CODEX_AUTH);
		enabled.deepseek = Boolean(await r.getApiKeyForProvider("deepseek"));
	}

	async function refreshAll(force = false) {
		await detectProviders();
		render();
		await Promise.all(PROVIDERS.map((id) => poll(id, force)));
	}

	pi.on("session_start", async (_e, ctx) => {
		ctxRef = ctx;
		if (!ctx.hasUI) return;
		void refreshAll(true);
		if (timer) clearInterval(timer);
		timer = setInterval(() => void refreshAll(true), IDLE_REFRESH_MS);
		timer.unref?.();
	});

	pi.on("after_provider_response", async (event, ctx) => {
		ctxRef = ctx;
		const p = ctx.model?.provider;
		if (p === "anthropic") {
			const live = parseAnthropicHeaders((event as { headers?: Record<string, string> }).headers ?? {});
			if (!live.length) return;
			const s = state.claude;
			// Replace 5h/wk; keep any model-scoped windows from the last endpoint read.
			s.windows = [...live, ...s.windows.filter((w) => !live.some((l) => l.label === w.label))];
			s.error = s.errorDetail = undefined;
			enabled.claude = true;
			render();
		} else if (p === "openai" || p === "openai-codex") {
			void poll("gpt");
		}
	});

	pi.on("message_end", async (event, ctx) => {
		if (event.message.role !== "assistant" || event.message.provider !== "deepseek") return;
		ctxRef = ctx;
		enabled.deepseek = true;
		void poll("deepseek");
	});

	pi.on("session_shutdown", async () => {
		if (timer) clearInterval(timer);
		timer = undefined;
		ctxRef = undefined;
	});

	function providerLines(id: ProviderId): string[] {
		const s = state[id];
		const lines: string[] = [];
		const meta = [s.plan, s.source && `via ${s.source}`].filter(Boolean).join(", ");
		lines.push(`${s.name}${meta ? ` (${meta})` : ""}`);
		for (const w of s.windows) {
			const when = w.resetsAt ? ` — resets ${new Date(w.resetsAt).toLocaleString()} (${countdown(w.resetsAt)})` : "";
			lines.push(`  ${w.label.padEnd(6)} ${String(w.percent).padStart(3)}% used${when}`);
		}
		if (s.balance) {
			lines.push(`  Balance sufficient for API calls: ${s.balance.isAvailable ? "yes" : "no"}`);
			for (const b of s.balance.balances) {
				lines.push(`  ${b.currency} ${b.total} remaining (granted: ${b.granted ?? "n/a"}, topped-up: ${b.toppedUp ?? "n/a"})`);
			}
			lines.push("  Account credit, not a usage quota; no percentage or reset time provided.");
		}
		if (s.error) lines.push(`  ⚠ ${s.error === "login" ? "login needed" : "fetch failed"}${s.errorDetail ? `: ${s.errorDetail}` : ""}`);
		if (s.backoffUntil && Date.now() < s.backoffUntil) lines.push(`  rate-limited; retrying in ${countdown(s.backoffUntil)}`);
		return lines;
	}

	function providerData(id: ProviderId) {
		const s = state[id];
		return {
			provider: id,
			plan: s.plan,
			source: s.source,
			windows: s.windows.map((w) => ({
				window: w.label,
				usedPercent: w.percent,
				resetsAt: w.resetsAt ? new Date(w.resetsAt).toISOString() : undefined,
				resetsInMinutes: w.resetsAt ? Math.max(0, Math.round((w.resetsAt - Date.now()) / 60_000)) : undefined,
			})),
			balance: s.balance,
			error: s.error,
			errorDetail: s.errorDetail,
			backoffMinutes: s.backoffUntil && Date.now() < s.backoffUntil ? Math.ceil((s.backoffUntil - Date.now()) / 60_000) : undefined,
		};
	}

	pi.registerTool({
		name: "usage_check",
		label: "Usage check",
		description:
			"Report current subscription usage for Claude and GPT (percent of each rate-limit window used and when it resets) and the DeepSeek credit balance. Read-only. Results are cached for 30s, so repeated calls are cheap.",
		promptSnippet: "Check provider usage windows (Claude 5h/weekly, GPT) and DeepSeek balance",
		promptGuidelines: [
			"Use usage_check before launching expensive or parallel subagent work, or when a provider may be near its limit; prefer a provider with headroom and say so in the brief.",
		],
		parameters: Type.Object({
			provider: Type.Optional(
				Type.Union([Type.Literal("claude"), Type.Literal("gpt"), Type.Literal("deepseek"), Type.Literal("all")], {
					description: "Provider to check (default all)",
				}),
			),
			force: Type.Optional(Type.Boolean({ description: "Bypass the 30s cache and poll now (default false)" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			ctxRef = ctx;
			await detectProviders();
			const wanted = !params.provider || params.provider === "all" ? [...PROVIDERS] : [params.provider];
			await Promise.all(wanted.map((id) => poll(id, params.force === true)));
			const active = wanted.filter((id) => enabled[id]);
			if (!active.length) {
				return { content: [{ type: "text", text: "No matching provider is signed in or configured." }], details: { providers: [] } };
			}
			const text = [`Now: ${new Date().toLocaleString()}`, ...active.flatMap(providerLines)].join("\n");
			return { content: [{ type: "text", text }], details: { providers: active.map(providerData) } };
		},
	});

	pi.registerCommand("usage", {
		description: "Usage limits and DeepSeek balance: refresh + details (/usage resets toggles countdowns)",
		handler: async (args, ctx) => {
			ctxRef = ctx;
			if (args.trim() === "resets") {
				showResets = !showResets;
				render();
				ctx.ui.notify(`Reset countdowns ${showResets ? "shown" : "hidden"}`, "info");
				return;
			}
			await refreshAll(true);
			const lines: string[] = [];
			for (const id of PROVIDERS) {
				if (!enabled[id]) continue;
				lines.push(...providerLines(id));
			}
			ctx.ui.notify(lines.length ? lines.join("\n") : "No OAuth subscription providers or DeepSeek API key configured.", "info");
		},
	});
}
