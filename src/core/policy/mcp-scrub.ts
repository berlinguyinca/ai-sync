/**
 * Secret scrubbing for imported MCP servers. Fail closed and heuristic: anything that looks like
 * a credential is replaced by a `${MCP_<SERVER>_<KEY>}` placeholder (or removed) and recorded in
 * `inlineSecrets`; the value itself never leaves this module. Placeholder names and recorded keys
 * come only from validated identifiers, never from raw argument or URL text.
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

const SENSITIVE =
	/(key|token|secret|passw|pwd|auth|passphrase|cred|credential|cookie|signature|bearer|dsn|connection[-_.]?string|sig$|(^|[-_.])(pw|pat)$)/i;
const TOKEN_SOURCE =
	"(?<![A-Za-z])sk-[A-Za-z0-9_-]{6,}|(?:ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|xox[abps]-|ctx7sk-|glpat-)[A-Za-z0-9_-]{6,}|AKIA[0-9A-Z]{16}|eyJ[\\w-]+\\.[\\w-]+\\.[\\w-]+";
const TOKEN_SHAPE = new RegExp(TOKEN_SOURCE);
const ENTROPY = /^[A-Za-z0-9_-]{20,}$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_.-]{0,40}$/;
const FLAG = /^-{1,2}[A-Za-z0-9_.-]+$/;
const REF =
	/^(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|\{env:([A-Za-z_][A-Za-z0-9_]*)\})$/;
const REF_IN_TEXT = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ENV_ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/;
const HEADER = /^([A-Za-z0-9_-]+):\s*([\s\S]*)$/;
const HEADER_FLAGS = new Set(["--header", "-H", "--headers"]);
const URL_RE = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"<>`]+/g;
// The token stops only before a backslash that starts an escaped quote (in escaped JSON `\\"`
// closes it); any other backslash is part of the token. The alternatives start with disjoint
// characters, so the loop cannot backtrack. An escaped quote followed by more word text
// (`Bearer abc\"def`) is part of the token; before whitespace, the end or a closing mark it ends it.
const BEARER_RE = /\b(Bearer|Basic)(\s+)((?:[^\s'"\\]|\\[^'"]|\\['"](?=[^\s,;)\]}&|]))+)/gi;
const QUOTED = String.raw`\\["'][\s\S]*?\\["']|"(?:[^"\\]|\\.)*"|\$?'(?:[^'\\]|\\.)*'`;
const ASSIGN_RE = new RegExp(
	String.raw`(^|[\s;&|(,'"\`{])((?:--?)?[A-Za-z_][A-Za-z0-9_.-]*)(['"]?)=(${QUOTED}|[^\s'"]+)`,
	"g",
);
const FLAGVAL_RE = new RegExp(
	String.raw`(^|[\s;&|(,'"\`{])(--?[A-Za-z][A-Za-z0-9_.-]*)(?!['"]?=)(['"]?)(\s+|(?=['"]))(${QUOTED}|[^\s'"-][^\s'"]*)`,
	"g",
);
const WINSWITCH_RE = new RegExp(
	String.raw`(^|[\s;&|(,'"\`{])(\/[A-Za-z][A-Za-z0-9_.-]*)([:=])(${QUOTED}|[^\s'"]+)`,
	"g",
);
const HEADER_NAME_RE = /(^|[\s'"=,;])([A-Za-z0-9_-]+):(\s*)/g;
const HEADER_VALUE_RE = /(?:\\.|[^'"\\]|"(?:[^"\\]|\\.)*")*/y;
// Inside an enclosing quote the value ends at that quote's closing mark; the other quote is plain text.
const HEADER_VALUE_DQ_RE = /(?:\\.|[^"\\])*/y;
const HEADER_VALUE_SQ_RE = /(?:\\.|[^'\\])*/y;
// After `--header=` / `-H=` there is no quote: the value ends at whitespace.
const HEADER_VALUE_EQ_RE = /(?:\\.|[^\s'"\\]|"(?:[^"\\]|\\.)*"|'[^']*')*/y;
// Matches start only at the beginning of a backslash run (lookbehind), so long runs stay linear.
const JSONKV_RE =
	/((?<!\\)\\*"([A-Za-z0-9_.-]+)\\*"\s*:\s*)("(?:[^"\\]|\\[\s\S])*(?:"|$)|\\*"[^"\\]*\\*"|(?!\$\{)[^\s,}\]"'\\{[]+)/g;
const SENSITIVE_OPEN_RE = /(?<!\\)\\*"([A-Za-z0-9_.-]+)\\*"\s*:\s*(?=[{[])/g;
const placeholderState = new WeakMap<
	SecretCtx,
	{ used: Set<string>; next: Map<string, number>; size: number }
>();

export function refName(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const m = REF.exec(value.trim());
	return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

/** A reference whose variable name looks like an env name; `$HOME_secret` does not qualify. */
function safeRef(value: string): boolean {
	const name = refName(value);
	return name !== null && /^[A-Z_][A-Z0-9_]*$/.test(name);
}

export function refsIn(value: string): string[] {
	return [...value.matchAll(REF_IN_TEXT)].map((m) => m[1] ?? m[2] ?? "");
}

const ENV_REF_RE =
	/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|(?<![A-Za-z0-9_])\$([A-Za-z_][A-Za-z0-9_]*)|%(?![0-9A-Fa-f]{2}%)([A-Za-z_][A-Za-z0-9_]*)%|\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Variable names referenced in free text as `${V}`, `$V`, `%V%` or `{env:V}` (names only). */
export function envRefsIn(value: string): string[] {
	return [...value.matchAll(ENV_REF_RE)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4] ?? "");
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

/** `raw` when it is a safe identifier that is not itself secret-looking, else `fallback`. */
export function ident(raw: string, fallback: string): string {
	return IDENT.test(raw) && !secretLike(raw) ? raw : fallback;
}

export function recordSecret(ctx: SecretCtx, key: string): void {
	ctx.secrets.push({ server: ctx.id, key, source: ctx.source });
}

/** Records the secret under `key` and returns `${MCP_<SERVER>_<NAME>}`. */
function placeholderFor(ctx: SecretCtx, name: string, key: string): string {
	const base = `MCP_${upperSnake(ctx.id)}_${upperSnake(name) || "VALUE"}`;
	let state = placeholderState.get(ctx);
	if (state === undefined || state.size !== ctx.placeholders.length) {
		state = { used: new Set(ctx.placeholders), next: new Map(), size: ctx.placeholders.length };
		placeholderState.set(ctx, state);
	}
	let full = base;
	let n = state.next.get(base) ?? 2;
	while (state.used.has(full)) full = `${base}_${n++}`;
	state.next.set(base, n);
	recordSecret(ctx, key);
	ctx.placeholders.push(full);
	state.used.add(full);
	state.size = ctx.placeholders.length;
	return ["$", "{", full, "}"].join("");
}

function placeholder(ctx: SecretCtx, key: string, fallback: string): string {
	const safe = ident(key, fallback);
	return placeholderFor(ctx, safe, safe);
}

/** Identity form of scrubbed text: the server-specific part of placeholder names removed. */
export function neutral(text: string, ctx: SecretCtx): string {
	return text.replaceAll(`MCP_${upperSnake(ctx.id)}_`, "MCP_");
}

function needsScrub(key: string, value: string): boolean {
	if (value === "") return false;
	if (SENSITIVE.test(key)) return !safeRef(value);
	return refName(value) === null && secretLike(value);
}

function jsonLike(text: string): boolean {
	const t = text.trim();
	return /^[{[]/.test(t) && !t.startsWith("{{") && !t.startsWith("{env:");
}

/**
 * True when `body` mixes references with literal text that looks like a credential. Strict mode
 * (sensitive header or scheme) treats any alphanumeric remainder as a credential.
 */
function refsHideSecret(body: string, strict: boolean): boolean {
	const rest = body.replace(REF_IN_TEXT, "");
	return strict ? /[A-Za-z0-9]/.test(rest) : secretLike(rest) || secretLike(body);
}

function unquote(v: string): { quote: string; bare: string } {
	const esc = /^\\["']/.exec(v)?.[0];
	if (esc !== undefined && v.length >= 4 && v.endsWith(esc)) {
		return { quote: esc, bare: v.slice(2, -2) };
	}
	if (v.startsWith("$'") && v.length >= 3 && v.endsWith("'")) {
		// Double quotes so the placeholder that replaces the value still expands.
		return { quote: '"', bare: v.slice(2, -1) };
	}
	const q = v[0];
	return (q === '"' || q === "'") && v.length >= 2 && v.endsWith(q)
		? { quote: q, bare: v.slice(1, -1) }
		: { quote: "", bare: v };
}

// --- URLs -----------------------------------------------------------------------------------

function safeDecode(seg: string): string {
	try {
		return decodeURIComponent(seg);
	} catch {
		return seg;
	}
}

function scrubSegment(seg: string, ctx: SecretCtx): { text: string; changed: boolean } {
	const decoded = safeDecode(seg);
	const hasRef = refsIn(decoded).length > 0;
	const rest = hasRef ? decoded.replace(REF_IN_TEXT, "") : decoded;
	if (secretLike(rest) || secretLike(decoded)) {
		return { text: placeholderFor(ctx, "URL_TOKEN", "url:path"), changed: true };
	}
	return { text: hasRef ? decoded : seg, changed: false };
}

/**
 * Drops userinfo and fragment (any scheme), keeps only query params whose value is exactly a
 * `${VAR}` reference, and replaces token-looking path segments. Returns null when unparseable.
 */
export function scrubUrl(raw: string, ctx: SecretCtx): string | null {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	let changed = false;
	if (parsed.username !== "" || parsed.password !== "") {
		recordSecret(ctx, "url:userinfo");
		changed = true;
	}
	if (parsed.hash !== "") {
		recordSecret(ctx, "url:fragment");
		changed = true;
	}
	const kept: string[] = [];
	for (const [k, v] of parsed.searchParams) {
		const safeKey = ident(k, "");
		if (safeKey !== "" && /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(v)) {
			kept.push(`${encodeURIComponent(safeKey)}=${v}`);
		} else {
			recordSecret(ctx, `url:${ident(k, "query")}`);
			changed = true;
		}
	}
	const rawHost = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^/?#@]*@)?([^/?#]*)/.exec(raw)?.[1] ?? "";
	const host =
		refsIn(rawHost).length > 0 && !refsHideSecret(rawHost, false) ? rawHost : parsed.host;
	const segs = parsed.pathname.split("/").map((s) => scrubSegment(s, ctx));
	if (segs.some((s) => s.changed)) changed = true;
	if (!changed) return raw;
	const query = kept.length > 0 ? `?${kept.join("&")}` : "";
	return `${parsed.protocol}//${host}${segs.map((s) => s.text).join("/")}${query}`;
}

// --- inline text ----------------------------------------------------------------------------

/** Redacts credentials embedded anywhere in free text (shell strings, commands, values). */
function redactInline(text: string, ctx: SecretCtx, fb: string): string {
	let out = text.replace(URL_RE, (m) => scrubUrl(m, ctx) ?? placeholder(ctx, "url", "url"));
	out = out.replace(BEARER_RE, (m, scheme: string, ws: string, tok: string) =>
		safeRef(tok) || (refsIn(tok).length > 0 && !refsHideSecret(tok, true) && refsAllUpper(tok))
			? m
			: `${scheme}${ws}${placeholder(ctx, "bearer", fb)}`,
	);
	out = redactSensitiveOpen(out, ctx, fb);
	out = out.replace(JSONKV_RE, (m, head: string, key: string, val: string) => {
		if (!SENSITIVE.test(key) || safeRef(val) || val === "") return m;
		const open = /^\\*"/.exec(val)?.[0] ?? "";
		// A plain JSON string ends at its one real closing quote (or runs unterminated to the end).
		const plain = open === '"';
		const close =
			open === ""
				? ""
				: plain
					? val.length > 1 && /(?<!\\)(?:\\\\)*"$/.test(val)
						? '"'
						: ""
					: (/(?<!\\)\\*"$/.exec(val)?.[0] ?? "");
		const inner = val
			.slice(open.length, val.length - close.length)
			.replace(/^(?:Bearer|Basic)\s+/i, "");
		if (open !== "" && safeRef(inner)) return m;
		if (open !== "" && val.length <= open.length + close.length) return m;
		return `${head}${open}${placeholder(ctx, key, fb)}${close}`;
	});
	out = out.replace(ASSIGN_RE, (m, lead: string, name: string, cq: string, val: string) => {
		const { quote, bare } = unquote(val);
		const key = name.replace(/^-+/, "");
		if (!needsScrub(key, bare)) return m;
		return `${lead}${name}${cq}=${quote}${placeholder(ctx, key, fb)}${quote}`;
	});
	out = out.replace(WINSWITCH_RE, (m, lead: string, name: string, sep: string, val: string) => {
		const { quote, bare } = unquote(val);
		const key = name.slice(1);
		if (!SENSITIVE.test(key) || bare === "" || bare.startsWith("/") || safeRef(bare)) return m;
		return `${lead}${name}${sep}${quote}${placeholder(ctx, key, fb)}${quote}`;
	});
	out = out.replace(
		FLAGVAL_RE,
		(
			m,
			lead: string,
			flag: string,
			cq: string,
			ws: string,
			val: string,
			at: number,
			whole: string,
		) => {
			const { quote, bare } = unquote(val);
			const key = flag.replace(/^-+/, "");
			const head = `${lead}${flag}${cq}${ws}`;
			if (quote === "'" || quote === '"') {
				// Glued curl idiom `-H 'Name: Scheme '"$REF"`: the quoted part holds no value and the
				// glued tail is one safe reference; redactHeaders makes the final call.
				const rest = whole.slice(at + m.length);
				if (
					rest !== "" &&
					!/^\s/.test(rest) &&
					/^[A-Za-z0-9_-]+:\s*(?:(?:Bearer|Basic)\s+)?$/i.test(bare) &&
					gluedTailIsSafeRef(rest.slice(0, skipWord(rest, 0)))
				)
					return m;
			}
			if (!SENSITIVE.test(key)) {
				// Fail closed: a quoted payload after any flag may itself be a command line.
				return quote === "" ? m : `${head}${quote}${scrubValue(bare, ctx, fb)}${quote}`;
			}
			if (bare === "" || safeRef(bare)) return m;
			// `--cookie Cookie: value`: the word is a header name; redactHeaders takes the value.
			if (quote === "" && /^[A-Za-z0-9_-]+:$/.test(bare) && SENSITIVE.test(bare)) return m;
			return `${head}${quote}${placeholder(ctx, key, fb)}${quote}`;
		},
	);
	out = redactHeaders(out, ctx, fb);
	return out.replace(new RegExp(TOKEN_SOURCE, "g"), () => placeholder(ctx, "token", fb));
}

/**
 * `"key": {…}` / `"key": […]` under a sensitive key in free text: the whole balanced span goes
 * (to the end of the text when unbalanced).
 */
function redactSensitiveOpen(text: string, ctx: SecretCtx, fb: string): string {
	let out = "";
	let last = 0;
	for (const m of text.matchAll(SENSITIVE_OPEN_RE)) {
		const start = (m.index ?? 0) + m[0].length;
		if (start < last || !SENSITIVE.test(m[1] ?? "")) continue;
		let depth = 0;
		let end = text.length;
		for (let i = start; i < text.length; i++) {
			const c = text[i];
			if (c === "{" || c === "[") depth++;
			else if ((c === "}" || c === "]") && --depth === 0) {
				end = i + 1;
				break;
			}
		}
		out += `${text.slice(last, start)}${placeholder(ctx, m[1] ?? "", fb)}`;
		last = end;
	}
	return out + text.slice(last);
}

/** True when the text has references and every one is an upper-case env name. */
function refsAllUpper(text: string): boolean {
	const names = refsIn(text);
	return names.length > 0 && names.every((n) => /^[A-Z_][A-Z0-9_]*$/.test(n));
}

/** End of the shell word starting at `i`: stops at whitespace outside quotes and `\\x` escapes. */
function skipWord(text: string, from: number): number {
	let i = from;
	while (i < text.length) {
		const c = text[i] ?? "";
		if (/\s/.test(c)) break;
		if (c === "\\") {
			i += 2;
			continue;
		}
		if (c === '"' || c === "'") {
			// In ANSI-C `$'…'` a backslash escapes the next character, so `\\'` does not end the word.
			const escapes = c === '"' || text[i - 1] === "$";
			let j = i + 1;
			while (j < text.length && text[j] !== c) j += escapes && text[j] === "\\" ? 2 : 1;
			// An unterminated quote is the stray closer of the original value: just step over it.
			// An unterminated `$'` word is not a stray closer: it runs to the end (fail closed).
			i = j < text.length ? j + 1 : c === "'" && escapes ? text.length : i + 1;
			continue;
		}
		i++;
	}
	return Math.min(i, text.length);
}

/**
 * True when the shell word that started before `at` goes on past a closing quote: the text after
 * it is not the end of the text, whitespace, or a command separator (`;` `&` `|`). A run of closing
 * marks (`,` `)` `]` `}`) only ends the word when whitespace, the end or a separator follows it;
 * `"…"]tail` and `"…"),tail` continue the word, so their tails are not a real end.
 */
function wordContinues(text: string, at: number): boolean {
	let i = at;
	while (i < text.length && /[,)\]}]/.test(text[i] ?? "")) i++;
	const c = text[i];
	return c !== undefined && !/[\s;&|]/.test(c);
}

/**
 * The value of a header starting at `start`, to the closing mark of its enclosing quote. A closing
 * quote glued to more text (`"…"tail"`, `'…'\\''tail'`, `'…'"$TOKEN"`) is not the real end: fail
 * closed and take the rest of that shell word, so the tail cannot leak but later arguments stay.
 */
function headerValue(
	text: string,
	start: number,
	lead: string,
): { val: string; glued: boolean; head: string; tail: string } {
	const re =
		lead === '"'
			? HEADER_VALUE_DQ_RE
			: lead === "'"
				? HEADER_VALUE_SQ_RE
				: lead === "="
					? HEADER_VALUE_EQ_RE
					: HEADER_VALUE_RE;
	re.lastIndex = start;
	let end = start + (re.exec(text)?.[0].length ?? 0);
	const glued =
		(lead === '"' || lead === "'") && text[end] === lead && wordContinues(text, end + 1);
	const closeAt = end;
	if (glued) end = skipWord(text, end + 1);
	return {
		val: text.slice(start, end),
		glued,
		head: text.slice(start, closeAt),
		tail: glued ? text.slice(closeAt + 1, end) : "",
	};
}

/** True when the glued tail is exactly one safe reference, bare or in double quotes. */
function gluedTailIsSafeRef(tail: string): boolean {
	const inner =
		tail.length >= 2 && tail.startsWith('"') && tail.endsWith('"') ? tail.slice(1, -1) : tail;
	return !/\s/.test(inner) && safeRef(inner);
}

/**
 * `=` leads a header name only after a header-carrying word (`--header=`, `-H=`, `HTTP_HEADERS=`,
 * quoted spellings, and body/cookie flags that carry whole header lines). Fail closed: any word
 * naming a header, data, cookie or body keeps the redaction; plain `--scope=auth:read` does not.
 */
function eqLeadsHeader(text: string, eqAt: number): boolean {
	const before = text.slice(Math.max(0, eqAt - 80), eqAt);
	const word = /(?:^|[^A-Za-z0-9_.-])\\*['"]?([A-Za-z0-9_.-]+)\\*['"]?$/.exec(before)?.[1] ?? "";
	return HEADER_FLAGS.has(word) || /^-[Hbd]/.test(word) || /(header|data|cookie|body)/i.test(word);
}

/**
 * Sensitive `Name: value` pairs in free text: the whole value (to the closing quote) goes. A name
 * after `,` or `;` is a header only inside the value of an earlier header (`--header=Accept:x,
 * Authorization:s`): it inherits that header's quoting and so is redacted like any other.
 */
function redactHeaders(text: string, ctx: SecretCtx, fb: string): string {
	let out = "";
	let last = 0;
	let region: { lead: string; end: number } | null = null;
	for (const m of text.matchAll(HEADER_NAME_RE)) {
		const [whole = "", rawLead = "", name = "", ws = ""] = m;
		const at = m.index ?? 0;
		const start = at + whole.length;
		if (start < last) continue;
		const open = region !== null && at < region.end;
		let lead = rawLead;
		if (rawLead === "," || rawLead === ";") {
			if (region === null || !open) continue;
			lead = region.lead;
		} else if (!open) {
			const header = rawLead !== "=" || eqLeadsHeader(text, at);
			region = header
				? { lead: rawLead, end: start + headerValue(text, start, rawLead).val.length }
				: null;
		}
		if (!SENSITIVE.test(name)) continue;
		if (rawLead === "=" && !eqLeadsHeader(text, at)) continue;
		const { val, glued, head, tail } = headerValue(text, start, lead);
		if (val.trim() === "") continue;
		const scheme = /^(?:Bearer|Basic)\s+/i.exec(val)?.[0] ?? "";
		const body = val.slice(scheme.length);
		const lone = refName(body.trim()) !== null;
		if (glued) {
			// Keep only the exact idiom `'Name: Scheme '"$REF"`: nothing but the scheme before the
			// closing quote and one safe reference after it. Any other glued tail stays redacted.
			if (head === scheme && gluedTailIsSafeRef(tail)) {
				// A bare quoted word right after the kept idiom may be the value that was meant to
				// follow it (`'Authorization: Bearer '"$T" "secret"`): fail closed and redact it.
				const word = /^(\s+)(["'])[^\s"'\\/:-][^\s"'\\/:]*\2(?=\s|$)/.exec(
					text.slice(start + val.length),
				);
				if (word !== null) {
					const q = word[2] ?? '"';
					out += `${text.slice(last, start + val.length)}${word[1]}${q}${placeholder(ctx, name, fb)}${q}`;
					last = start + val.length + word[0].length;
				}
				continue;
			}
		} else if (lone ? safeRef(body) : refsAllUpper(body) && !refsHideSecret(body, true)) {
			continue;
		}
		out += `${text.slice(last, at)}${rawLead}${name}:${ws}${scheme}${placeholder(ctx, name, fb)}${glued ? lead : ""}`;
		last = start + val.length;
	}
	return out + text.slice(last);
}

// --- JSON -----------------------------------------------------------------------------------

function scrubJsonValue(v: unknown, sensitive: boolean, ctx: SecretCtx, fb: string): unknown {
	if (Array.isArray(v)) return v.map((x) => scrubJsonValue(x, sensitive, ctx, fb));
	if (typeof v === "object" && v !== null) {
		const out: Record<string, unknown> = {};
		for (const [k, x] of Object.entries(v)) {
			const key = redactInline(k, ctx, fb);
			out[key] = scrubJsonValue(x, sensitive || SENSITIVE.test(k), ctx, ident(k, fb));
		}
		return out;
	}
	if (v === null || v === "") return v;
	if (typeof v === "string" && (sensitive ? safeRef(v) : refName(v) !== null)) return v;
	if (sensitive) return placeholder(ctx, fb, fb);
	return typeof v === "string" ? scrubValue(v, ctx, fb) : v;
}

/** JSON objects/arrays: sensitive keys and token-shaped values are replaced; unparseable is secret. */
function scrubJson(text: string, ctx: SecretCtx, fb: string): string {
	try {
		return JSON.stringify(scrubJsonValue(JSON.parse(text), false, ctx, fb));
	} catch {
		return placeholder(ctx, fb, fb);
	}
}

// --- values and args ------------------------------------------------------------------------

/** Scrubs one value of unknown shape (JSON, token, or free text with embedded credentials). */
function scrubValue(value: string, ctx: SecretCtx, fb: string): string {
	if (value === "" || refName(value) !== null) return value;
	const t = value.trim();
	if (jsonLike(t)) return scrubJson(t, ctx, fb);
	if (secretLike(value) && ENTROPY.test(value)) return placeholder(ctx, fb, fb);
	if (!/\s/.test(value) && refsIn(value).length > 0 && refsHideSecret(value, false)) {
		return placeholder(ctx, fb, fb);
	}
	return redactInline(value, ctx, fb);
}

function scrubHeaderValue(value: string, ctx: SecretCtx, fb: string): string {
	const m = HEADER.exec(value);
	if (m === null) return placeholder(ctx, "header", fb);
	const [, name = "", rest = ""] = m;
	const scheme = /^(Bearer|Basic)\s+/i.exec(rest)?.[0] ?? "";
	const body = rest.slice(scheme.length);
	const strict = SENSITIVE.test(name) || scheme !== "";
	if (body === "" || (strict ? safeRef(body) : refName(body) !== null)) return value;
	if (strict && refName(body) !== null) return `${name}: ${scheme}${placeholder(ctx, name, fb)}`;
	if (refsIn(body).length > 0) {
		const hide = refsHideSecret(body, strict) || (strict && !refsAllUpper(body));
		return hide ? `${name}: ${scheme}${placeholder(ctx, name, fb)}` : value;
	}
	if (SENSITIVE.test(name) || scheme !== "" || secretLike(body)) {
		return `${name}: ${scheme}${placeholder(ctx, name, fb)}`;
	}
	return scrubValue(value, ctx, fb);
}

function scrubAssign(name: string, value: string, prefix: string, ctx: SecretCtx, fb: string) {
	if (needsScrub(name, value) && (!jsonLike(value) || SENSITIVE.test(name))) {
		return `${prefix}${name}=${placeholder(ctx, name, fb)}`;
	}
	return `${prefix}${name}=${scrubValue(value, ctx, ident(name, fb))}`;
}

/** One CLI arg; `prev` is the preceding arg (to recognise `-e NAME=v`, `--header V`, `--flag V`). */
function scrubArg(arg: string, prev: string | undefined, index: number, ctx: SecretCtx): string {
	const fb = `ARG${index}`;
	if (prev !== undefined && HEADER_FLAGS.has(prev)) return scrubHeaderValue(arg, ctx, fb);
	if (prev !== undefined && FLAG.test(prev) && !/^--[A-Za-z]/.test(arg)) {
		const flag = prev.replace(/^-+/, "");
		if (SENSITIVE.test(flag) && !HEADER_FLAGS.has(prev)) {
			return safeRef(arg) ? arg : placeholder(ctx, flag, fb);
		}
	}
	if (arg.startsWith("-")) return scrubFlagArg(arg, ctx, fb);
	const assign = ENV_ASSIGN.exec(arg);
	if (assign !== null) return scrubAssign(assign[1] ?? "", assign[2] ?? "", "", ctx, fb);
	return scrubValue(arg, ctx, fb);
}

function scrubFlagArg(arg: string, ctx: SecretCtx, fb: string): string {
	const attached = /^(-[A-Za-z])([A-Z_][A-Z0-9_]*)=([\s\S]*)$/.exec(arg);
	if (attached !== null) {
		return scrubAssign(attached[2] ?? "", attached[3] ?? "", attached[1] ?? "", ctx, fb);
	}
	const eq = arg.indexOf("=");
	if (eq < 0) {
		const h = /^(-H)(\S[\s\S]*)$/.exec(arg);
		return h === null ? scrubValue(arg, ctx, fb) : `-H${scrubHeaderValue(h[2] ?? "", ctx, fb)}`;
	}
	const flag = arg.slice(0, eq);
	const value = arg.slice(eq + 1);
	if (HEADER_FLAGS.has(flag)) return `${flag}=${scrubHeaderValue(value, ctx, fb)}`;
	const name = flag.replace(/^-+/, "");
	if (SENSITIVE.test(name) && value !== "" && !safeRef(value)) {
		return `${flagOut(flag, fb)}=${placeholder(ctx, name, fb)}`;
	}
	const assign = ENV_ASSIGN.exec(value);
	if (assign !== null) return scrubAssign(assign[1] ?? "", assign[2] ?? "", `${flag}=`, ctx, fb);
	if (!jsonLike(value) && needsScrub(name, value)) {
		return `${flagOut(flag, fb)}=${placeholder(ctx, name, fb)}`;
	}
	return `${flagOut(flag, fb)}=${scrubValue(value, ctx, ident(name, fb))}`;
}

/** A flag name safe to emit; anything odd (or secret-looking) is replaced by `--<fallback>`. */
function flagOut(flag: string, fb: string): string {
	return /^-{1,2}[A-Za-z0-9_.-]{1,40}$/.test(flag) && !secretLike(flag) ? flag : `--${fb}`;
}

/** Scrubs a command string (which may carry flags, tokens or URLs). */
export function scrubCommand(command: string, ctx: SecretCtx): string {
	return scrubValue(command, ctx, "COMMAND");
}

export interface ScrubbedArgs {
	args: string[];
	/** Scrubbed args with the server-specific part of placeholder names removed. */
	idArgs: string[];
}

/** Scrubs every arg regardless of the flag that precedes it. */
export function scrubArgs(args: string[], ctx: SecretCtx): ScrubbedArgs {
	const out = args.map((arg, i) => scrubArg(arg, args[i - 1], i, ctx));
	return { args: out, idArgs: out.map((a) => neutral(a, ctx)) };
}
