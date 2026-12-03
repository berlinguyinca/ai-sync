import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import { rewritePathsForRepo } from "../path-rewriter.js";
import { EnvName, type HarnessId, McpServer } from "./schema.js";

/**
 * Import of MCP servers from Claude, Codex, OpenCode and Pi into one de-duplicated list
 * (spec §The policy source, §Secrets). Inline secret values are never kept: they are reported
 * by name and location in `inlineSecrets`, and the server references them by variable name.
 */

export interface InlineSecret {
	server: string;
	key: string;
	/** Config file relative to home, e.g. `.config/opencode/opencode.json`. */
	source: string;
}

export interface McpImport {
	servers: McpServer[];
	inlineSecrets: InlineSecret[];
	/** Same server name with a different definition in another harness; the first one wins. */
	conflicts: string[];
	/** Entries or fields that could not be mapped, one human-readable line each. */
	unmapped: string[];
}

export interface ImportMcpOptions {
	/** Provenance timestamp; defaults to now. */
	now?: Date;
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

interface Normalized {
	server: McpServer;
	identity: string;
}

const SENSITIVE = /(key|token|secret|passw|auth|credential)/i;
const REF =
	/^(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|\{env:([A-Za-z_][A-Za-z0-9_]*)\})$/;
const REF_IN_TEXT = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

function isObject(v: unknown): v is Json {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toRepo(value: string, home: string): string {
	return JSON.parse(rewritePathsForRepo(JSON.stringify(value), home)) as string;
}

function upperSnake(s: string): string {
	return s
		.replace(/[^A-Za-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toUpperCase();
}

function slugOf(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+|-+$/g, "");
	if (slug !== "") return slug;
	return `server-${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
}

function refName(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const m = REF.exec(value.trim());
	return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

function refsIn(value: string): string[] {
	return [...value.matchAll(REF_IN_TEXT)].map((m) => m[1] ?? m[2] ?? "");
}

interface SecretCtx {
	name: string;
	source: string;
	secrets: InlineSecret[];
}

function secretName(ctx: SecretCtx, key: string): string {
	return `MCP_${upperSnake(ctx.name)}_${upperSnake(key)}`;
}

function recordSecret(ctx: SecretCtx, key: string): void {
	ctx.secrets.push({ server: ctx.name, key, source: ctx.source });
}

/** Replaces inline values of secret-looking flags with `${MCP_<SERVER>_<FLAG>}` placeholders. */
function scrubArgs(
	args: string[],
	ctx: SecretCtx,
): { args: string[]; idArgs: string[]; envNames: string[] } {
	const out: string[] = [];
	const idArgs: string[] = [];
	const envNames: string[] = [];
	/** Returns the placeholder, or null when the value is already a reference or empty. */
	const scrub = (flag: string, value: string): string | null => {
		if (refName(value) !== null || value === "") return null;
		const env = secretName(ctx, flag);
		recordSecret(ctx, flag);
		envNames.push(env);
		return `\${${env}}`;
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		const eq = arg.indexOf("=");
		const flag = arg.replace(/^-+/, "").split("=")[0] as string;
		const sensitive = arg.startsWith("-") && SENSITIVE.test(flag);
		if (sensitive && eq > 0) {
			const placeholder = scrub(flag, arg.slice(eq + 1));
			out.push(placeholder === null ? arg : `${arg.slice(0, eq + 1)}${placeholder}`);
			idArgs.push(placeholder === null ? arg : `${arg.slice(0, eq + 1)}<secret>`);
			continue;
		}
		out.push(arg);
		idArgs.push(arg);
		const next = args[i + 1];
		if (sensitive && eq < 0 && next !== undefined && !next.startsWith("-")) {
			const placeholder = scrub(flag, next);
			out.push(placeholder ?? next);
			idArgs.push(placeholder === null ? next : "<secret>");
			i++;
		}
	}
	return { args: out, idArgs, envNames };
}

/** Env variable NAMES for env entries and headers; inline values become `inlineSecrets`. */
function envNamesOf(raw: RawServer, ctx: SecretCtx, unmapped: string[]): string[] {
	const names: string[] = [...raw.envRefs];
	for (const [key, value] of Object.entries(raw.env)) {
		names.push(key);
		const ref = refName(value);
		if (ref !== null || value === "" || value === undefined) continue;
		recordSecret(ctx, key);
	}
	for (const [header, value] of Object.entries(raw.headers)) {
		const text = typeof value === "string" ? value : "";
		const refs = refsIn(text);
		names.push(...refs);
		if (text !== "" && refs.length === 0) recordSecret(ctx, `header:${header}`);
		unmapped.push(`${raw.harness}:${raw.name}: header ${header} not mapped`);
	}
	return names;
}

/** Drops credentials from a URL (userinfo and secret-looking query params), recording each. */
function scrubUrl(url: string, ctx: SecretCtx): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return url;
	}
	if (parsed.username !== "" || parsed.password !== "") {
		recordSecret(ctx, "url:userinfo");
		parsed.username = "";
		parsed.password = "";
	}
	for (const key of [...parsed.searchParams.keys()]) {
		if (!SENSITIVE.test(key) || refName(parsed.searchParams.get(key)) !== null) continue;
		recordSecret(ctx, `url:${key}`);
		parsed.searchParams.delete(key);
	}
	return parsed.href;
}

interface Collected {
	byName: Map<string, { norm: Normalized; sources: string[] }>;
	secrets: InlineSecret[];
	conflicts: string[];
	unmapped: string[];
	addedAt: string;
	home: string;
}

function normalize(raw: RawServer, c: Collected): Normalized | null {
	const ctx: SecretCtx = { name: raw.name, source: raw.source, secrets: [] };
	const label = `${raw.harness}:${raw.name}`;
	const scrubbed = scrubArgs(
		raw.args.map((a) => toRepo(a, c.home)),
		ctx,
	);
	const env = [...envNamesOf(raw, ctx, c.unmapped), ...scrubbed.envNames];
	const url = raw.url === undefined ? undefined : scrubUrl(raw.url, ctx);
	const command = raw.command === undefined ? undefined : toRepo(raw.command, c.home);
	c.secrets.push(...ctx.secrets);
	for (const note of raw.notes) c.unmapped.push(`${label}: ${note}`);
	const badEnv = env.filter((n) => !EnvName.safeParse(n).success);
	for (const n of badEnv) c.unmapped.push(`${label}: env name ${n} is not a valid variable name`);
	const server = {
		id: slugOf(raw.name),
		provenance: { source: `import:${raw.harness}`, addedAt: c.addedAt },
		transport: raw.transport,
		...(command !== undefined ? { command } : {}),
		...(raw.transport === "stdio" ? { args: scrubbed.args } : {}),
		...(url !== undefined ? { url } : {}),
		env: [...new Set(env.filter((n) => !badEnv.includes(n)))].sort(),
	};
	const parsed = McpServer.safeParse(server);
	if (!parsed.success) {
		c.unmapped.push(`${label}: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
		return null;
	}
	const identity = JSON.stringify([raw.transport, command ?? null, scrubbed.idArgs, url ?? null]);
	return { server: parsed.data, identity };
}

function describe(n: Normalized): string {
	const s = n.server;
	return s.transport === "stdio" ? [s.command, ...(s.args ?? [])].join(" ") : `${s.url}`;
}

function collect(raw: RawServer, c: Collected): void {
	const norm = normalize(raw, c);
	if (norm === null) return;
	const dupById = [...c.byName.values()].find((e) => e.norm.identity === norm.identity);
	const same = c.byName.get(norm.server.id);
	if (dupById !== undefined) {
		dupById.norm.server.env = [...new Set([...dupById.norm.server.env, ...norm.server.env])].sort();
		dupById.sources.push(raw.harness);
		return;
	}
	if (same !== undefined) {
		c.conflicts.push(
			`${norm.server.id}: ${same.sources[0]} (${describe(same.norm)}) vs ${raw.harness} (${describe(norm)})`,
		);
		return;
	}
	c.byName.set(norm.server.id, { norm, sources: [raw.harness] });
}

async function readText(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

type Parsed = { data: Json } | { error: string } | null;

async function readConfig(file: string, kind: "json" | "toml"): Promise<Parsed> {
	const text = await readText(file);
	if (text === null) return null;
	const name = path.basename(file);
	try {
		const data: unknown = kind === "json" ? JSON.parse(text) : parseToml(text);
		return isObject(data) ? { data } : { error: `${name}: not an object` };
	} catch (err) {
		return { error: `${name}: ${err instanceof Error ? err.message : String(err)}` };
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
	return { raw };
}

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
	file: string[];
	kind: "json" | "toml";
	pick: (data: Json) => unknown;
	read: (source: string) => Reader;
}

const SOURCES: SourceDef[] = [
	{
		file: [".claude.json"],
		kind: "json",
		pick: (d) => d.mcpServers,
		read: (s) => (n, v) => readClaudeLike(n, v, "claude", s),
	},
	{
		file: [".codex", "config.toml"],
		kind: "toml",
		pick: (d) => d.mcp_servers,
		read: (s) => (n, v) => readCodexServer(n, v, s),
	},
	{
		file: [".config", "opencode", "opencode.json"],
		kind: "json",
		pick: (d) => d.mcp,
		read: (s) => (n, v) => readOpenCodeServer(n, v, s),
	},
	{
		file: [".pi", "agent", "mcp.json"],
		kind: "json",
		pick: (d) => d.mcpServers,
		read: (s) => (n, v) => readClaudeLike(n, v, "pi", s),
	},
];

/**
 * Reads MCP servers from `~/.claude.json`, `~/.codex/config.toml`,
 * `~/.config/opencode/opencode.json` and `~/.pi/agent/mcp.json` (all relative to `home`).
 * Servers with the same transport and command/args or URL are merged; the same name with a
 * different definition is reported in `conflicts` and the first definition wins.
 */
export async function importMcp(home: string, options: ImportMcpOptions = {}): Promise<McpImport> {
	const c: Collected = {
		byName: new Map(),
		secrets: [],
		conflicts: [],
		unmapped: [],
		addedAt: (options.now ?? new Date()).toISOString(),
		home,
	};
	for (const def of SOURCES) {
		const source = def.file.join("/");
		const parsed = await readConfig(path.join(home, ...def.file), def.kind);
		if (parsed === null) continue;
		if ("error" in parsed) c.unmapped.push(parsed.error);
		else ingest(def.pick(parsed.data), def.read(source), c, source);
	}
	return {
		servers: [...c.byName.values()].map((e) => e.norm.server),
		inlineSecrets: c.secrets,
		conflicts: c.conflicts,
		unmapped: c.unmapped,
	};
}
