import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { rewritePathsForRepo } from "../path-rewriter.js";
import type { HookDef, HookEvent, MachineFile, Policy } from "./schema.js";
import { slugify } from "./slug.js";

/** Import of Claude hooks into abstract policy hooks, plus per-machine gating (spec §Hooks). */

export interface ImportHooksResult {
	hooks: HookDef[];
	/** Entries that could not be mapped, one human-readable line each. */
	unmapped: string[];
}

export interface ImportHooksOptions {
	/** Provenance timestamp; defaults to now. */
	now?: Date;
}

export const EVENT_MAP: Readonly<Record<string, HookEvent>> = {
	SessionStart: "session_start",
	PreToolUse: "pre_tool",
	PostToolUse: "post_tool",
	Stop: "stop",
	UserPromptSubmit: "user_prompt",
};

const INTERPRETERS = new Set(["node", "bash", "sh", "zsh", "python", "python3", "npx", "env"]);
/** ai-sync's own deny-floor hook is owned by permissions, never imported as a hook. */
const OWN_HOOK = /^ai-sync\s+hook\b/;
const LOOPBACK_PORT = /(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):(\d{2,5})\b/;
/** Claude hook fields with no abstract equivalent; each one dropped is reported. */
const UNMAPPED_FIELDS = ["headers", "allowedEnvVars", "timeout"] as const;
const HERDR_PORT = "7878";

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `NAME=value` prefix: its value may be a secret, so it never feeds the id slug. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function slugOf(command: string): string {
	const tokens = command
		.split(/\s+/)
		.map((t) => t.replace(/^['"]/, ""))
		.filter((t) => t !== "" && !ENV_ASSIGNMENT.test(t));
	const token = tokens.find((t) => !INTERPRETERS.has(t) && !t.startsWith("-")) ?? tokens[0] ?? "";
	const slug = slugify(path.basename(token));
	if (slug !== "") return slug;
	return INTERPRETERS.has(token) ? token : "hook";
}

/** `<slug>-<hash8>` where the hash covers event, matcher and the home-independent command. */
function idOf(event: HookEvent, matcher: string | undefined, command: string): string {
	const hash = createHash("sha256")
		.update(`${event}\0${matcher ?? ""}\0${command}`)
		.digest("hex")
		.slice(0, 8);
	return `${slugOf(command)}-${hash}`;
}

function toRepoPath(command: string, home: string): string {
	return (JSON.parse(rewritePathsForRepo(JSON.stringify(command), home)) as string).trim();
}

/** POSIX single-quote: wrap in '...' and turn each ' into '\'' . */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function requiresOf(command: string): string[] | undefined {
	const port = LOOPBACK_PORT.exec(command)?.[1];
	if (port === undefined) return undefined;
	return [port === HERDR_PORT ? `service:herdr-${port}` : `service:loopback-${port}`];
}

function httpUrl(raw: unknown): URL | null {
	if (typeof raw !== "string") return null;
	try {
		const url = new URL(raw);
		return url.protocol === "http:" || url.protocol === "https:" ? url : null;
	} catch {
		return null;
	}
}

/** Resolves one Claude hook object to a command string, or an unmapped reason. */
function commandOf(h: Json): { command: string } | { reason: string } {
	if (h.type === "http") {
		if (typeof h.url !== "string" || h.url.trim() === "")
			return { reason: "http hook without url" };
		const url = httpUrl(h.url);
		if (url === null) return { reason: "unsupported http hook url" };
		// Claude feeds the event JSON to a command hook on stdin; mirror that for HTTP hooks.
		return {
			command: `curl -fsS -X POST -H 'Content-Type: application/json' --data @- ${shellQuote(url.href)}`,
		};
	}
	if (h.type !== "command" && h.type !== undefined) {
		return { reason: `unsupported hook type ${String(h.type)}` };
	}
	if (typeof h.command !== "string" || h.command.trim() === "") {
		return { reason: "command hook without command" };
	}
	return { command: h.command };
}

function isOwnHook(h: Json, command: string): boolean {
	return typeof h._aiSync === "string" || OWN_HOOK.test(command.trim());
}

interface Ctx {
	home: string;
	addedAt: string;
	byId: Map<string, HookDef>;
	unmapped: string[];
}

function addHook(ctx: Ctx, event: HookEvent, matcher: string | undefined, command: string): void {
	const cmd = toRepoPath(command, ctx.home);
	const id = idOf(event, matcher, cmd);
	if (ctx.byId.has(id)) return;
	const requires = requiresOf(cmd);
	ctx.byId.set(id, {
		id,
		provenance: { source: "import:claude", addedAt: ctx.addedAt },
		event,
		command: cmd,
		...(matcher !== undefined && matcher !== "" ? { matcher } : {}),
		...(requires ? { requires } : {}),
		harnesses: ["all"],
		status: "active",
	});
}

function importGroup(ctx: Ctx, event: HookEvent, group: unknown, at: string): void {
	if (!isObject(group)) {
		ctx.unmapped.push(`${at}: not an object`);
		return;
	}
	if (!Array.isArray(group.hooks)) {
		ctx.unmapped.push(`${at}: hooks is not a list`);
		return;
	}
	const matcher = typeof group.matcher === "string" ? group.matcher : undefined;
	for (const h of group.hooks as unknown[]) {
		if (!isObject(h)) {
			ctx.unmapped.push(`${at}: not an object`);
			continue;
		}
		const res = commandOf(h);
		if ("reason" in res) ctx.unmapped.push(`${at}: ${res.reason}`);
		else if (!isOwnHook(h, res.command)) {
			for (const f of UNMAPPED_FIELDS)
				if (h[f] !== undefined) ctx.unmapped.push(`${at}: ${f} not mapped`);
			addHook(ctx, event, matcher, res.command);
		}
	}
}

function importEvent(ctx: Ctx, name: string, groups: unknown): void {
	const event = EVENT_MAP[name];
	if (event === undefined) {
		ctx.unmapped.push(`${name}: unsupported event`);
		return;
	}
	if (!Array.isArray(groups)) {
		ctx.unmapped.push(`${name}: not a list`);
		return;
	}
	groups.forEach((g, i) => {
		importGroup(ctx, event, g, `${name}[${i}]`);
	});
}

async function readSettings(file: string): Promise<{ settings: Json } | { error: string } | null> {
	let raw: string;
	try {
		raw = await fs.readFile(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		return isObject(parsed) ? { settings: parsed } : { error: "settings.json: not an object" };
	} catch (err) {
		return { error: `settings.json: ${err instanceof Error ? err.message : String(err)}` };
	}
}

/**
 * Maps hooks in `<home>/.claude/settings.json` to abstract hooks. Home-directory paths become
 * `{{HOME}}`; loopback-port calls gain `requires: ["service:herdr-<port>"]`.
 */
export async function importHooks(
	home: string,
	options: ImportHooksOptions = {},
): Promise<ImportHooksResult> {
	const read = await readSettings(path.join(home, ".claude", "settings.json"));
	if (read === null) return { hooks: [], unmapped: [] };
	if ("error" in read) return { hooks: [], unmapped: [read.error] };
	const raw = read.settings.hooks;
	if (raw === undefined) return { hooks: [], unmapped: [] };
	if (!isObject(raw)) return { hooks: [], unmapped: ["hooks: not an object"] };
	const ctx: Ctx = {
		home,
		addedAt: (options.now ?? new Date()).toISOString(),
		byId: new Map(),
		unmapped: [],
	};
	for (const [name, groups] of Object.entries(raw)) importEvent(ctx, name, groups);
	return { hooks: [...ctx.byId.values()], unmapped: ctx.unmapped };
}

/**
 * Hooks active on a machine: every `requires` entry must be in the machine's `provides`
 * (no machine file provides nothing), and an explicit `hooks: { <id>: false }` disables one.
 */
export function hooksFor(p: Policy, m: MachineFile | null): HookDef[] {
	const provides = new Set(m?.provides ?? []);
	return p.hooks.filter(
		(h) =>
			h.status !== "pending" &&
			m?.hooks[h.id] !== false &&
			(h.requires ?? []).every((r) => provides.has(r)),
	);
}
