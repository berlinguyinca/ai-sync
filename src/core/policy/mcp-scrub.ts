/**
 * Secret scrubbing for imported MCP servers. Fail closed: anything that looks like a credential
 * is replaced by a `${MCP_<SERVER>_<KEY>}` placeholder (or removed) and recorded in
 * `inlineSecrets`; the value itself never leaves this module.
 */

export interface InlineSecret {
	server: string;
	key: string;
	/** Config file relative to home, e.g. `.config/opencode/opencode.json`. */
	source: string;
}

export interface SecretCtx {
	/** Stable server id (slug), used in placeholder names and `inlineSecrets`. */
	id: string;
	source: string;
	secrets: InlineSecret[];
	/** Placeholder variable names introduced by scrubbing. */
	placeholders: string[];
}

export const SENSITIVE = /(key|token|secret|passw|auth|credential|cookie|signature|sig$)/i;
const TOKEN_SHAPE =
	/(?:\b(?:sk-|ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|xox[abps]-|ctx7sk-|glpat-)[A-Za-z0-9_-]{6,}|AKIA[0-9A-Z]{16})/;
const ENTROPY = /^[A-Za-z0-9_-]{24,}$/;
const REF =
	/^(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|\{env:([A-Za-z_][A-Za-z0-9_]*)\})$/;
const REF_IN_TEXT = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ENV_ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/;
const HEADER = /^([A-Za-z0-9-]+):\s*([\s\S]*)$/;
const HEADER_FLAGS = new Set(["--header", "-H", "--headers"]);

export function refName(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const m = REF.exec(value.trim());
	return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

export function refsIn(value: string): string[] {
	return [...value.matchAll(REF_IN_TEXT)].map((m) => m[1] ?? m[2] ?? "");
}

export function upperSnake(s: string): string {
	return s
		.replace(/[^A-Za-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toUpperCase();
}

/** True for known token shapes and for long mixed letter/digit strings. */
export function secretLike(value: string): boolean {
	if (TOKEN_SHAPE.test(value)) return true;
	return ENTROPY.test(value) && /[A-Za-z]/.test(value) && /[0-9]/.test(value);
}

export function recordSecret(ctx: SecretCtx, key: string): void {
	ctx.secrets.push({ server: ctx.id, key, source: ctx.source });
}

/** Records the secret and returns the `${MCP_<SERVER>_<KEY>}` placeholder for it. */
function placeholder(ctx: SecretCtx, key: string): string {
	return placeholderFor(ctx, upperSnake(key) || "VALUE", key);
}

function needsScrub(key: string, value: string): boolean {
	if (value === "" || refName(value) !== null) return false;
	return SENSITIVE.test(key) || secretLike(value);
}

/** A scrubbed value and its identity form (secret replaced by a neutral marker). */
interface Scrubbed {
	out: string;
	id: string;
}

const same = (v: string): Scrubbed => ({ out: v, id: v });

function scrubHeader(arg: string, ctx: SecretCtx): Scrubbed {
	const m = HEADER.exec(arg);
	if (m === null) return scrubBare(arg, ctx, "header");
	const [, name = "", value = ""] = m;
	const scheme = /^(Bearer|Basic)\s+/i.exec(value)?.[0] ?? "";
	const rest = value.slice(scheme.length);
	const flagged = SENSITIVE.test(name) || scheme !== "" || secretLike(rest);
	if (!flagged || rest === "" || refName(rest) !== null || refsIn(rest).length > 0)
		return same(arg);
	return { out: `${name}: ${scheme}${placeholder(ctx, name)}`, id: `${name}: ${scheme}<secret>` };
}

function scrubBare(value: string, ctx: SecretCtx, key: string): Scrubbed {
	if (!needsScrub(key, value)) return same(value);
	return { out: placeholder(ctx, key), id: "<secret>" };
}

function scrubAssign(name: string, value: string, prefix: string, ctx: SecretCtx): Scrubbed {
	if (!needsScrub(name, value)) return same(`${prefix}${name}=${value}`);
	return {
		out: `${prefix}${name}=${placeholder(ctx, name)}`,
		id: `${prefix}${name}=<secret>`,
	};
}

/** One CLI arg; `prev` is the preceding arg (to recognise `-e NAME=v`, `--header V`, `--flag V`). */
function scrubArg(arg: string, prev: string | undefined, index: number, ctx: SecretCtx): Scrubbed {
	if (/^https?:\/\//i.test(arg)) return scrubUrlArg(arg, ctx);
	if (prev !== undefined && HEADER_FLAGS.has(prev)) return scrubHeader(arg, ctx);
	const flagEq = /^(-{1,2}[A-Za-z0-9-]+)=([\s\S]*)$/.exec(arg);
	if (flagEq !== null) return scrubFlagEq(flagEq[1] ?? "", flagEq[2] ?? "", ctx);
	const assign = ENV_ASSIGN.exec(arg);
	if (assign !== null) return scrubAssign(assign[1] ?? "", assign[2] ?? "", "", ctx);
	if (arg.startsWith("-")) return same(arg);
	const prevFlag = prev?.startsWith("-") === true ? prev.replace(/^-+/, "") : null;
	if (prevFlag !== null && SENSITIVE.test(prevFlag)) return scrubBare(arg, ctx, prevFlag);
	return scrubBare(arg, ctx, `arg${index}`);
}

function scrubFlagEq(flag: string, value: string, ctx: SecretCtx): Scrubbed {
	const name = flag.replace(/^-+/, "");
	if (HEADER_FLAGS.has(flag)) {
		const h = scrubHeader(value, ctx);
		return { out: `${flag}=${h.out}`, id: `${flag}=${h.id}` };
	}
	const assign = ENV_ASSIGN.exec(value);
	if (assign !== null) return scrubAssign(assign[1] ?? "", assign[2] ?? "", `${flag}=`, ctx);
	if (/^https?:\/\//i.test(value)) {
		const u = scrubUrlArg(value, ctx);
		return { out: `${flag}=${u.out}`, id: `${flag}=${u.id}` };
	}
	if (!needsScrub(name, value)) return same(`${flag}=${value}`);
	return { out: `${flag}=${placeholder(ctx, name)}`, id: `${flag}=<secret>` };
}

function scrubUrlArg(arg: string, ctx: SecretCtx): Scrubbed {
	const u = scrubUrl(arg, ctx);
	if (u === null) return { out: placeholder(ctx, "url"), id: "<secret>" };
	return u;
}

export interface ScrubbedArgs {
	args: string[];
	idArgs: string[];
}

/** Scrubs every arg regardless of the flag that precedes it. */
export function scrubArgs(args: string[], ctx: SecretCtx): ScrubbedArgs {
	const out: string[] = [];
	const idArgs: string[] = [];
	args.forEach((arg, i) => {
		const s = scrubArg(arg, args[i - 1], i, ctx);
		out.push(s.out);
		idArgs.push(s.id);
	});
	return { args: out, idArgs };
}

function safeDecode(seg: string): string {
	try {
		return decodeURIComponent(seg);
	} catch {
		return seg;
	}
}

function scrubPath(pathname: string, ctx: SecretCtx): { out: string; id: string } {
	const out: string[] = [];
	const id: string[] = [];
	for (const seg of pathname.split("/")) {
		const decoded = safeDecode(seg);
		if (refsIn(decoded).length > 0) {
			out.push(decoded);
			id.push(decoded);
		} else if (secretLike(decoded)) {
			out.push(placeholderFor(ctx, "URL_TOKEN", "url:path"));
			id.push("<secret>");
		} else {
			out.push(seg);
			id.push(seg);
		}
	}
	return { out: out.join("/"), id: id.join("/") };
}

/** Placeholder `${MCP_<SERVER>_<NAME>}` recorded under `key`. */
function placeholderFor(ctx: SecretCtx, name: string, key: string): string {
	const full = `MCP_${upperSnake(ctx.id)}_${name}`;
	recordSecret(ctx, key);
	ctx.placeholders.push(full);
	return ["$", "{", full, "}"].join("");
}

/**
 * Drops userinfo and fragment, keeps only query params whose value is exactly a `${VAR}`
 * reference, and replaces token-looking path segments. Returns null when the URL is unparseable.
 */
export function scrubUrl(raw: string, ctx: SecretCtx): Scrubbed | null {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	if (parsed.username !== "" || parsed.password !== "") recordSecret(ctx, "url:userinfo");
	if (parsed.hash !== "") recordSecret(ctx, "url:fragment");
	const kept: string[] = [];
	for (const [k, v] of parsed.searchParams) {
		if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(v)) kept.push(`${encodeURIComponent(k)}=${v}`);
		else recordSecret(ctx, `url:${k}`);
	}
	const p = scrubPath(parsed.pathname, ctx);
	const query = kept.length > 0 ? `?${kept.join("&")}` : "";
	const origin = `${parsed.protocol}//${parsed.host}`;
	return { out: `${origin}${p.out}${query}`, id: `${origin}${p.id}${query}` };
}
