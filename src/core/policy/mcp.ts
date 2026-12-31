import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parse as parseToml, TomlError } from "smol-toml";
import { rewritePathsForRepo } from "../path-rewriter.js";
import {
	envRefsIn,
	type InlineSecret,
	ident,
	neutral,
	recordSecret,
	refName,
	refsIn,
	type SecretCtx,
	scrubArgs,
	scrubCommand,
	scrubUrl,
} from "./mcp-scrub.js";
import { EnvName, type HarnessId, McpServer } from "./schema.js";
import { slugify } from "./slug.js";

/**
 * Import of MCP servers from Claude, Codex, OpenCode and Pi into one de-duplicated list
 * (spec §The policy source, §Secrets). Fail closed: secret values are never kept. They are
 * reported by name and location in `inlineSecrets`, and the server references them by variable
 * name. `servers`, `unmapped` and `conflicts` are safe to commit.
 */

export type { InlineSecret };

export interface McpImport {
	servers: McpServer[];
	inlineSecrets: InlineSecret[];
	/** Same server name with a different definition in another harness; the first one wins. */
	conflicts: string[];
	/** Entries or fields that could not be mapped, one human-readable line each (no values). */
	unmapped: string[];
	/** Every harness that defines each server id, including a conflicting or merged definition. */
	harnessesOf: Record<string, HarnessId[]>;
}

export interface ImportMcpOptions {
	/** Provenance timestamp; defaults to now. */
	now?: Date;
	/** Read only the config of these harnesses (default: all). */
	harnesses?: readonly HarnessId[];
}

type Json = Record<string, unknown>;
type Transport = McpServer["transport"];

/** A server as read from one harness, before secrets are removed and identity is computed. */
interface RawServer {
	name: string;
	harness: HarnessId;
	source: string;
	transport: Transport;
	command?: string;
	args: string[];
	url?: string;
	env: Record<string, unknown>;
	headers: Record<string, unknown>;
	/** Variable names that are referenced rather than set inline. */
	envRefs: string[];
	notes: string[];
}

/** A normalized server. `realEnv` are real variable names; `placeholders` come from scrubbing. */
interface Normalized {
	server: McpServer;
	identity: string;
	realEnv: string[];
	placeholders: string[];
	secrets: InlineSecret[];
}

function isObject(v: unknown): v is Json {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toRepo(value: string, home: string): string {
	return JSON.parse(rewritePathsForRepo(JSON.stringify(value), home)) as string;
}

/** Stable server id for a harness entry name (the `server` of an `InlineSecret`). */
export function slugOf(name: string): string {
	const slug = slugify(name);
	if (slug !== "") return slug;
	return `server-${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
}

/**
 * Env variable NAMES for env entries, headers and text references. Names are never taken from
 * raw text: a key that is not a safe identifier is reported as `env:ENTRY<n>` / `header:HEADER<n>`.
 */
/** An env name for reports: the name only when it is a valid, non-secret-looking variable name. */
function envShown(name: string, i: number): string {
	const safe = ident(name, "");
	return safe !== "" && EnvName.safeParse(safe).success ? safe : `ENTRY${i}`;
}

function realEnvOf(raw: RawServer, ctx: SecretCtx, unmapped: string[], refs: string[]): string[] {
	const label = `${raw.harness}:${raw.name}`;
	const names: string[] = [];
	const addName = (name: string, at: string, n: number): void => {
		const safe = ident(name, "");
		if (safe !== "" && EnvName.safeParse(safe).success) names.push(safe);
		else {
			const shown = `${at.startsWith("header") ? "HEADER" : "ENTRY"}${n}`;
			unmapped.push(`${label}: ${at} ${shown} is not a valid variable name`);
		}
	};
	raw.envRefs.forEach((r, i) => {
		addName(r, "env reference", i);
	});
	refs.forEach((r, i) => {
		addName(r, "referenced variable", i);
	});
	Object.entries(raw.env).forEach(([key, value], i) => {
		addName(key, "env name", i);
		const target = refName(value);
		if (target !== null && target !== key) {
			unmapped.push(`${label}: env ${envShown(key, i)} references ${envShown(target, i)}`);
		}
		if (typeof value === "string" && value !== "" && refName(value) === null) {
			const shown = envShown(key, i);
			recordSecret(ctx, shown === `ENTRY${i}` ? `env:${shown}` : shown);
		}
	});
	Object.entries(raw.headers).forEach(([header, value], i) => {
		const text = typeof value === "string" ? value : "";
		const found = refsIn(text);
		found.forEach((r) => {
			addName(r, "header reference", i);
		});
		const safe = `HEADER${i}`;
		if (text !== "" && found.length === 0) recordSecret(ctx, `header:${safe}`);
		unmapped.push(`${label}: header ${safe} not mapped`);
	});
	return names;
}

interface Entry {
	norm: Normalized;
	harnesses: HarnessId[];
	realEnv: Set<string>;
}

interface Collected {
	byId: Map<string, Entry>;
	/** First definition seen under each server id, including ones merged into another server. */
	names: Map<string, { identity: string; harness: HarnessId; text: string }>;
	secrets: InlineSecret[];
	conflicts: string[];
	unmapped: string[];
	/** Server id -> harnesses that define it (every sighting, even a conflicting one). */
	seen: Map<string, Set<HarnessId>>;
	addedAt: string;
	home: string;
}

function normalize(raw: RawServer, c: Collected): Normalized | null {
	const id = slugOf(raw.name);
	const ctx: SecretCtx = { id, source: raw.source, secrets: [], placeholders: [] };
	const label = `${raw.harness}:${raw.name}`;
	const scrubbed = scrubArgs(
		raw.args.map((a) => toRepo(a, c.home)),
		ctx,
	);
	const repoCommand = raw.command === undefined ? undefined : toRepo(raw.command, c.home);
	const url = raw.url === undefined ? undefined : scrubUrl(raw.url, ctx);
	const command = repoCommand === undefined ? undefined : scrubCommand(repoCommand, ctx);
	// References come from scrubbed text only, so fragments of secrets never become names.
	const refs = [...scrubbed.args, url ?? "", command ?? ""]
		.flatMap((t) => envRefsIn(t))
		.filter((n) => !ctx.placeholders.includes(n));
	const real = realEnvOf(raw, ctx, c.unmapped, refs);
	for (const note of raw.notes) c.unmapped.push(`${label}: ${note}`);
	if (raw.url !== undefined && url === null) {
		c.unmapped.push(`${raw.source}:${raw.name}: unparseable url`);
		c.secrets.push(...ctx.secrets);
		return null;
	}
	const realEnv = [...new Set(real)];
	const server = {
		id,
		provenance: { source: `import:${raw.harness}`, addedAt: c.addedAt },
		transport: raw.transport,
		...(command !== undefined ? { command } : {}),
		...(raw.transport === "stdio" ? { args: scrubbed.args } : {}),
		...(url ? { url } : {}),
		env: [...new Set([...realEnv, ...ctx.placeholders])].sort(),
	};
	const parsed = McpServer.safeParse(server);
	c.secrets.push(...ctx.secrets);
	if (!parsed.success) {
		c.unmapped.push(`${label}: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
		return null;
	}
	const identity = JSON.stringify([
		raw.transport,
		command === undefined ? null : neutral(command, ctx),
		scrubbed.idArgs,
		url === undefined || url === null ? null : neutral(url, ctx),
	]);
	return { server: parsed.data, identity, realEnv, placeholders: ctx.placeholders, secrets: [] };
}

function describe(n: Normalized): string {
	const s = n.server;
	return s.transport === "stdio" ? [s.command, ...(s.args ?? [])].join(" ") : `${s.url}`;
}

function remapSecrets(c: Collected, from: string, to: string, before: number): void {
	for (let i = before; i < c.secrets.length; i++) {
		const sec = c.secrets[i] as InlineSecret;
		if (sec.server === from) c.secrets[i] = { ...sec, server: to };
	}
}

/**
 * Adds a server. A duplicate (same identity) contributes only its real env names; its own
 * placeholders are dropped and its inline secrets are re-attributed to the surviving server.
 */
function collect(raw: RawServer, c: Collected): void {
	const before = c.secrets.length;
	const norm = normalize(raw, c);
	if (norm === null) return;
	const sighted = c.seen.get(norm.server.id) ?? new Set<HarnessId>();
	sighted.add(raw.harness);
	c.seen.set(norm.server.id, sighted);
	// Name collisions are checked first, against the first definition under each name (even one
	// that was merged into a differently named server), so a conflict cannot vanish by dedupe.
	const first = c.names.get(norm.server.id);
	if (first !== undefined && first.identity !== norm.identity) {
		c.conflicts.push(
			`${norm.server.id}: ${first.harness} (${first.text}) vs ${raw.harness} (${describe(norm)})`,
		);
		return;
	}
	if (first === undefined) {
		c.names.set(norm.server.id, {
			identity: norm.identity,
			harness: raw.harness,
			text: describe(norm),
		});
	}
	const dup = [...c.byId.values()].find((e) => e.norm.identity === norm.identity);
	if (dup !== undefined) {
		for (const n of norm.realEnv) dup.realEnv.add(n);
		dup.norm.server.env = [...new Set([...dup.realEnv, ...dup.norm.placeholders])].sort();
		dup.harnesses.push(raw.harness);
		remapSecrets(c, norm.server.id, dup.norm.server.id, before);
		return;
	}
	c.byId.set(norm.server.id, {
		norm,
		harnesses: [raw.harness],
		realEnv: new Set(norm.realEnv),
	});
}

type Text = { text: string } | { error: string } | null;

async function readText(file: string, label: string): Promise<Text> {
	try {
		return { text: await fs.readFile(file, "utf8") };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return null;
		return { error: `${label}: unreadable (${code ?? "unknown"})` };
	}
}

type Parsed = { data: Json } | { error: string } | null;

/** Parse errors never include the library message: it can quote file content. */
async function readConfig(file: string, label: string, kind: "json" | "toml"): Promise<Parsed> {
	const read = await readText(file, label);
	if (read === null || "error" in read) return read;
	const name = path.basename(file);
	try {
		const data: unknown = kind === "json" ? JSON.parse(read.text) : parseToml(read.text);
		return isObject(data) ? { data } : { error: `${name}: not an object` };
	} catch (err) {
		if (err instanceof TomlError) {
			return { error: `${name}: invalid TOML at line ${err.line} column ${err.column}` };
		}
		return { error: `${name}: invalid ${kind === "json" ? "JSON" : "TOML"}` };
	}
}

function strings(v: unknown): string[] {
	return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function record(v: unknown): Json {
	return isObject(v) ? v : {};
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

function base(name: string, harness: HarnessId, source: string): RawServer {
	return {
		name,
		harness,
		source,
		transport: "stdio",
		args: [],
		env: {},
		headers: {},
		envRefs: [],
		notes: [],
	};
}

/** Claude/Pi shape: `{ type?, command, args, env, url, headers }`. */
function readClaudeLike(name: string, v: unknown, harness: HarnessId, source: string) {
	if (!isObject(v)) return { error: `${harness}:${name}: not an object` };
	const raw = base(name, harness, source);
	const url = str(v.url);
	const type = str(v.type) ?? (url !== undefined ? "http" : "stdio");
	if (type !== "stdio" && type !== "http" && type !== "sse") {
		return { error: `${harness}:${name}: unsupported transport ${type}` };
	}
	raw.transport = type;
	raw.command = str(v.command);
	raw.args = strings(v.args);
	raw.url = url;
	raw.env = record(v.env);
	raw.headers = record(v.headers);
	if (v.headersHelper !== undefined) raw.notes.push("headersHelper not mapped");
	return { raw };
}

const CODEX_UNMAPPED = [
	"cwd",
	"startup_timeout_sec",
	"startup_timeout_ms",
	"tool_timeout_sec",
] as const;

function readCodexServer(name: string, v: unknown, source: string) {
	if (!isObject(v)) return { error: `codex:${name}: not an object` };
	const raw = base(name, "codex", source);
	const url = str(v.url);
	raw.transport = url !== undefined ? "http" : "stdio";
	raw.command = str(v.command);
	raw.args = strings(v.args);
	raw.url = url;
	raw.env = record(v.env);
	raw.headers = record(v.http_headers);
	raw.envRefs = [
		...strings(v.env_vars),
		...Object.values(record(v.env_http_headers)).flatMap(strings2),
	];
	const bearer = str(v.bearer_token_env_var);
	if (bearer !== undefined) raw.envRefs.push(bearer);
	for (const f of CODEX_UNMAPPED) if (v[f] !== undefined) raw.notes.push(`${f} not mapped`);
	if (v.enabled === false) raw.notes.push("disabled in source; imported as enabled");
	return { raw };
}

function strings2(v: unknown): string[] {
	return typeof v === "string" ? [v] : [];
}

function readOpenCodeServer(name: string, v: unknown, source: string) {
	if (!isObject(v)) return { error: `opencode:${name}: not an object` };
	const raw = base(name, "opencode", source);
	if (v.type === "remote") {
		raw.transport = "http";
		raw.url = str(v.url);
		raw.headers = record(v.headers);
	} else if (v.type === "local" || v.type === undefined) {
		const cmd = strings(v.command);
		raw.command = cmd[0];
		raw.args = cmd.slice(1);
		raw.env = record(v.environment);
	} else return { error: `opencode:${name}: unsupported type ${String(v.type)}` };
	if (v.enabled === false) raw.notes.push("disabled in source; imported as enabled");
	return { raw };
}

type Reader = (name: string, v: unknown) => { raw: RawServer } | { error: string };

function ingest(servers: unknown, read: Reader, c: Collected, at: string): void {
	if (servers === undefined) return;
	if (!isObject(servers)) {
		c.unmapped.push(`${at}: not an object`);
		return;
	}
	for (const [name, v] of Object.entries(servers)) {
		const res = read(name, v);
		if ("error" in res) c.unmapped.push(res.error);
		else collect(res.raw, c);
	}
}

interface SourceDef {
	harness: HarnessId;
	/** Config file path and the label reported for it (never an absolute home path). */
	locate: (home: string) => { file: string; source: string };
	kind: "json" | "toml";
	pick: (data: Json) => unknown;
	read: (source: string) => Reader;
}

/**
 * The config file under `$ENV` when set, else under `<home>/<fallback>`. The label is
 * home-relative when possible, otherwise `$ENV/<rel>`; never an absolute path.
 */
function under(
	home: string,
	env: string,
	fallback: string[],
	rel: string[],
): { file: string; source: string } {
	const override = process.env[env];
	const base = override ? override : path.join(home, ...fallback);
	const file = path.join(base, ...rel);
	const relHome = path.relative(home, file);
	const inHome = !relHome.startsWith("..") && !path.isAbsolute(relHome);
	const source = inHome ? relHome.split(path.sep).join("/") : `$${env}/${rel.join("/")}`;
	return { file, source };
}

// Mirrors getCodexConfigDir / getOpenCodeConfigDir / getPiConfigDir, relative to `home`.
const SOURCES: SourceDef[] = [
	{
		harness: "claude",
		locate: (home) => ({ file: path.join(home, ".claude.json"), source: ".claude.json" }),
		kind: "json",
		pick: (d) => d.mcpServers,
		read: (s) => (n, v) => readClaudeLike(n, v, "claude", s),
	},
	{
		harness: "codex",
		locate: (home) => under(home, "CODEX_HOME", [".codex"], ["config.toml"]),
		kind: "toml",
		pick: (d) => d.mcp_servers,
		read: (s) => (n, v) => readCodexServer(n, v, s),
	},
	{
		harness: "opencode",
		locate: (home) => under(home, "XDG_CONFIG_HOME", [".config"], ["opencode", "opencode.json"]),
		kind: "json",
		pick: (d) => d.mcp,
		read: (s) => (n, v) => readOpenCodeServer(n, v, s),
	},
	{
		harness: "pi",
		locate: (home) => under(home, "PI_CODING_AGENT_DIR", [".pi", "agent"], ["mcp.json"]),
		kind: "json",
		pick: (d) => d.mcpServers,
		read: (s) => (n, v) => readClaudeLike(n, v, "pi", s),
	},
];

/** Where an `InlineSecret.source` label lives on disk, and which harness reads it. */
export function locateMcpSource(
	home: string,
	source: string,
): { file: string; harness: HarnessId } | undefined {
	for (const def of SOURCES) {
		const found = def.locate(home);
		if (found.source === source) return { file: found.file, harness: def.harness };
	}
	return undefined;
}

/**
 * Reads MCP servers from `~/.claude.json`, `$CODEX_HOME|~/.codex/config.toml`,
 * `$XDG_CONFIG_HOME|~/.config/opencode/opencode.json` and `$PI_CODING_AGENT_DIR|~/.pi/agent/mcp.json`.
 * Servers with the same transport and command/args or URL are merged; the same name with a
 * different definition is reported in `conflicts` and the first definition wins.
 */
export async function importMcp(home: string, options: ImportMcpOptions = {}): Promise<McpImport> {
	const c: Collected = {
		byId: new Map(),
		names: new Map(),
		secrets: [],
		conflicts: [],
		unmapped: [],
		seen: new Map(),
		addedAt: (options.now ?? new Date()).toISOString(),
		home,
	};
	for (const def of SOURCES.filter((d) => options.harnesses?.includes(d.harness) ?? true)) {
		const { file, source } = def.locate(home);
		const parsed = await readConfig(file, path.basename(file), def.kind);
		if (parsed === null) continue;
		if ("error" in parsed) c.unmapped.push(parsed.error);
		else ingest(def.pick(parsed.data), def.read(source), c, source);
	}
	return {
		servers: [...c.byId.values()].map((e) => e.norm.server),
		inlineSecrets: c.secrets,
		conflicts: c.conflicts,
		unmapped: c.unmapped,
		harnessesOf: Object.fromEntries([...c.seen].map(([id, hs]) => [id, [...hs]])),
	};
}
