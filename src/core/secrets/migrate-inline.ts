/**
 * Moves inline MCP secrets found during `policy import` into the encrypted store and replaces
 * them in the local harness file with a `${NAME}` reference.
 *
 * Safety contract (secret values never appear in results, errors or logs; only names and reasons):
 *   1. Nothing is touched before every precondition holds (location found, value is a literal,
 *      no env shadowing, no different value already stored under the name).
 *   2. `setSecret`, then `getSecret` read-back compared with the original value.
 *   3. Only then is the local file rewritten: backed up (mode 600) first, written atomically
 *      (temp file + rename) with its mode preserved. Any earlier failure leaves it byte-identical.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { claudeRef, openCodeRef, type Ref } from "../policy/harness/mcp-json.js";
import { type InlineSecret, locateMcpSource, slugOf } from "../policy/mcp.js";
import { refName, upperSnake } from "../policy/mcp-scrub.js";
import type { HarnessId } from "../policy/schema.js";
import {
	getSecret,
	listSecretNames,
	type SecretsContext,
	SecretsUnavailableError,
	setSecret,
} from "./store.js";

export interface MigrateResult {
	/** Secret names now held in the store and referenced from the local file. */
	moved: string[];
	/** Items that could not be moved; the local file is untouched. Names and reasons only. */
	failed: { name: string; reason: string }[];
	/** Items deliberately left in place (not a plain env entry, unreadable harness, already done). */
	skipped: { name: string; reason: string }[];
}

export interface MigrateOptions {
	home: string;
	ctx: SecretsContext;
	/** Private directory (inside the state dir's backups/policy) for pre-rewrite copies. */
	backupRoot: string;
}

type Json = Record<string, unknown>;

/** Where each harness keeps the env of an MCP server; Codex TOML cannot read env references. */
const ENV_FIELD: Partial<Record<HarnessId, { servers: string; env: string; ref: Ref }>> = {
	claude: { servers: "mcpServers", env: "env", ref: claudeRef },
	pi: { servers: "mcpServers", env: "env", ref: claudeRef },
	// OpenCode expands only `{env:NAME}`; a literal `${NAME}` would reach the server unexpanded.
	opencode: { servers: "mcp", env: "environment", ref: openCodeRef },
};

export function toSecretName(server: string, key: string): string {
	return `MCP_${upperSnake(server)}_${upperSnake(key)}`;
}

const isObject = (v: unknown): v is Json =>
	typeof v === "object" && v !== null && !Array.isArray(v);

class Skip extends Error {}
class Fail extends Error {}

interface Loaded {
	file: string;
	raw: Buffer;
	mode: number;
	doc: Json;
	env: Json;
	value: string;
	ref: Ref;
}

async function load(s: InlineSecret, opts: MigrateOptions): Promise<Loaded> {
	const src = locateMcpSource(opts.home, s.source);
	if (src === undefined) throw new Skip("unknown source file");
	const fields = ENV_FIELD[src.harness];
	if (fields === undefined) {
		throw new Skip("harness cannot read env references; value stays machine-local");
	}
	let file: string;
	let raw: Buffer;
	try {
		file = await fs.realpath(src.file);
		raw = await fs.readFile(file);
	} catch {
		throw new Skip("source file not found");
	}
	let doc: unknown;
	try {
		doc = JSON.parse(raw.toString("utf8"));
	} catch {
		throw new Skip("source file is not valid JSON");
	}
	const servers = isObject(doc) ? doc[fields.servers] : undefined;
	const matches = isObject(servers)
		? Object.entries(servers).filter(([name]) => slugOf(name) === s.server)
		: [];
	if (matches.length > 1) {
		throw new Fail("ambiguous: several servers share this id; rename one and import again");
	}
	const entry = matches[0]?.[1];
	const env = isObject(entry) ? entry[fields.env] : undefined;
	const value = isObject(env) ? env[s.key] : undefined;
	if (!isObject(doc) || !isObject(env) || value === undefined) {
		throw new Skip("not a plain env entry; left in place for manual review");
	}
	if (typeof value !== "string" || value === "")
		throw new Skip("not a plain env entry; left in place for manual review");
	if (refName(value) !== null) throw new Skip("already a reference");
	const mode = (await fs.stat(file)).mode & 0o777;
	return { file, raw, mode, doc, env, value, ref: fields.ref };
}

/** Store write, then read-back compare. Returns normally only when the encrypted store holds `value`. */
async function storeVerified(name: string, value: string, ctx: SecretsContext): Promise<void> {
	// Same rule as getSecret: only a non-empty variable shadows the store.
	if (process.env[name]) {
		throw new Fail("an environment variable of that name would shadow the store");
	}
	try {
		// A value found only in the machine-local fallback file is not in the synced store.
		if ((await listSecretNames(ctx)).includes(name)) {
			const existing = await getSecret(name, ctx);
			if (existing !== undefined && existing !== value) {
				throw new Fail("collision: store holds a different value");
			}
		} else {
			await setSecret(name, value, ctx);
		}
		const stored = (await listSecretNames(ctx)).includes(name);
		if (!stored || (await getSecret(name, ctx)) !== value) {
			throw new Fail("store read-back mismatch");
		}
	} catch (err) {
		if (err instanceof Fail) throw err;
		if (err instanceof SecretsUnavailableError) {
			throw new Fail("secret store unavailable (sops not found)");
		}
		// Error text from the store is not trusted to be value-free; report the class only.
		throw new Fail(`store write failed (${err instanceof Error ? err.name : "unknown error"})`);
	}
}

async function backupOnce(l: Loaded, opts: MigrateOptions, done: Set<string>): Promise<void> {
	if (done.has(l.file)) return;
	await fs.mkdir(opts.backupRoot, { recursive: true, mode: 0o700 });
	await fs.chmod(opts.backupRoot, 0o700);
	const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
	const dest = path.join(opts.backupRoot, `${path.basename(l.file)}.${stamp}.${done.size}`);
	await fs.writeFile(dest, l.raw, { flag: "wx", mode: 0o600 });
	done.add(l.file);
}

function indentOf(text: string): string | number {
	return /^([\t ]+)"/m.exec(text)?.[1] ?? 2;
}

/** Re-reads the file, refuses if it changed since it was parsed, then replaces it atomically. */
async function rewrite(l: Loaded, key: string, ref: string): Promise<void> {
	const text = l.raw.toString("utf8");
	l.env[key] = ref;
	const next = `${JSON.stringify(l.doc, null, indentOf(text))}${text.endsWith("\n") ? "\n" : ""}`;
	if (!(await fs.readFile(l.file)).equals(l.raw)) throw new Fail("file changed while migrating");
	const tmp = `${l.file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
	try {
		await fs.writeFile(tmp, next, { flag: "wx", mode: l.mode });
		await fs.chmod(tmp, l.mode);
		await fs.rename(tmp, l.file);
	} finally {
		await fs.rm(tmp, { force: true });
	}
}

export async function migrateInlineSecrets(
	found: InlineSecret[],
	opts: MigrateOptions,
): Promise<MigrateResult> {
	const result: MigrateResult = { moved: [], failed: [], skipped: [] };
	const backedUp = new Set<string>();
	const seen = new Set<string>();
	for (const s of found) {
		const name = toSecretName(s.server, s.key);
		const id = `${s.source}\0${s.server}\0${s.key}`;
		if (seen.has(id)) continue;
		seen.add(id);
		try {
			const l = await load(s, opts);
			await storeVerified(name, l.value, opts.ctx);
			try {
				await backupOnce(l, opts, backedUp);
				await rewrite(l, s.key, l.ref(name));
			} catch (err) {
				if (err instanceof Fail) throw err;
				throw new Fail("could not rewrite the local file");
			}
			result.moved.push(name);
		} catch (err) {
			if (err instanceof Skip) result.skipped.push({ name, reason: err.message });
			else if (err instanceof Fail) result.failed.push({ name, reason: err.message });
			else result.failed.push({ name, reason: "unexpected error" });
		}
	}
	return result;
}
