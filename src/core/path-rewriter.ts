import { parse as parseToml } from "smol-toml";

/** Thrown when TOML path rewriting cannot produce valid TOML. */
export class PathRewriteError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PathRewriteError";
	}
}

/** TOML files already warned about (once per file path per process). */
const warnedTomlFiles = new Set<string>();

type StringKind = "basic" | "literal" | "ml-basic" | "ml-literal";

/** Index just past the closing delimiter of the string starting at `start`. */
function findStringEnd(content: string, start: number, kind: StringKind): number {
	const delim = kind === "ml-basic" ? '"""' : kind === "ml-literal" ? "'''" : content[start];
	const multiline = kind === "ml-basic" || kind === "ml-literal";
	const escapes = kind === "basic" || kind === "ml-basic";
	let i = start + delim.length;
	while (i < content.length) {
		if (escapes && content[i] === "\\") {
			i += 2;
			continue;
		}
		if (!multiline && content[i] === "\n") return i;
		if (content.startsWith(delim, i)) {
			let end = i + delim.length;
			// Multi-line strings may close with up to two extra quote characters.
			if (multiline) {
				while (end - i < delim.length + 2 && content[end] === delim[0]) end++;
			}
			return end;
		}
		i++;
	}
	return content.length;
}

/**
 * Rewrites every quoted string (values, quoted keys, table headers) in TOML text.
 * Comments, bare keys, ordering and whitespace are copied through byte-for-byte. Input and output
 * are both parsed with smol-toml; either failing yields PathRewriteError.
 */
function rewriteTomlStrings(
	content: string,
	transform: (raw: string, kind: StringKind) => string,
	fallback: () => string,
	fileName: string,
): string {
	try {
		parseToml(content);
	} catch (err) {
		// Hand-edited/malformed input: keep the pre-TOML-support tolerance.
		const detail = err instanceof Error ? err.message : String(err);
		if (!warnedTomlFiles.has(fileName)) {
			warnedTomlFiles.add(fileName);
			console.warn(
				`Warning: could not parse TOML for ${fileName}, falling back to string replacement: ${detail}`,
			);
		}
		return fallback();
	}
	let out = "";
	let i = 0;
	let depth = 0; // [ / { nesting inside values
	let lineStart = true;
	let inHeader = false;
	while (i < content.length) {
		const ch = content[i];
		if (ch === "\n") {
			out += ch;
			i++;
			lineStart = true;
			inHeader = false;
			continue;
		}
		if (lineStart && ch !== " " && ch !== "\t" && ch !== "\r") {
			lineStart = false;
			if (depth === 0 && ch === "[") inHeader = true;
		}
		if (ch === "#") {
			const nl = content.indexOf("\n", i);
			const end = nl === -1 ? content.length : nl;
			out += content.slice(i, end);
			i = end;
			continue;
		}
		if (ch === '"' || ch === "'") {
			const triple = content.startsWith(ch.repeat(3), i);
			const kind: StringKind =
				ch === '"' ? (triple ? "ml-basic" : "basic") : triple ? "ml-literal" : "literal";
			const open = triple ? 3 : 1;
			const end = findStringEnd(content, i, kind);
			const token = content.slice(i, end);
			// Keys and table headers are rewritten too: Codex keys project trust on paths.
			const bodyEnd = token.length - open;
			const body = token.slice(open, bodyEnd);
			out += token.slice(0, open) + transform(body, kind) + token.slice(bodyEnd);
			i = end;
			continue;
		}
		if (!inHeader) {
			if (ch === "[" || ch === "{") depth++;
			else if ((ch === "]" || ch === "}") && depth > 0) depth--;
		}
		out += ch;
		i++;
	}
	try {
		parseToml(out);
	} catch (err) {
		throw new PathRewriteError(`TOML output does not parse: ${(err as Error).message}`);
	}
	return out;
}

/** Home directory spellings as they appear inside the raw body of a string of `kind`. */
function homeVariants(homeDir: string, kind: StringKind): string[] {
	const raw = new Set<string>([homeDir]);
	if (homeDir.includes("\\")) raw.add(homeDir.replaceAll("\\", "/"));
	const escaped = kind === "basic" || kind === "ml-basic";
	return [...raw].map((v) => (escaped ? v.replaceAll("\\", "\\\\") : v));
}

function rewriteTomlForRepo(content: string, homeDir: string, fileName: string): string {
	return rewriteTomlStrings(
		content,
		(raw, kind) => {
			let result = raw;
			for (const v of homeVariants(homeDir, kind)) result = result.replaceAll(v, "{{HOME}}");
			return result;
		},
		() => content.replaceAll(homeDir, "{{HOME}}"),
		fileName,
	);
}

function rewriteTomlForLocal(content: string, homeDir: string, fileName: string): string {
	return rewriteTomlStrings(
		content,
		(raw, kind) => {
			const [native] = homeVariants(homeDir, kind);
			return raw.replaceAll("{{HOME}}", () => native);
		},
		() => content.replaceAll("{{HOME}}", () => homeDir),
		fileName,
	);
}

function isToml(fileName?: string): boolean {
	return fileName?.toLowerCase().endsWith(".toml") ?? false;
}

/**
 * Recursively walks a JSON value and applies a transform to every string leaf.
 * Returns a new value (does not mutate).
 */
function deepMapStrings(value: unknown, transform: (s: string) => string): unknown {
	if (typeof value === "string") {
		return transform(value);
	}
	if (Array.isArray(value)) {
		return value.map((item) => deepMapStrings(item, transform));
	}
	if (value !== null && typeof value === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, val] of Object.entries(value)) {
			result[key] = deepMapStrings(val, transform);
		}
		return result;
	}
	return value; // numbers, booleans, null
}

/**
 * Detects the indentation used in a JSON string.
 * Returns the indent argument for JSON.stringify (number of spaces or undefined for compact).
 */
function detectIndent(content: string): number | undefined {
	const match = content.match(/^[\t ]*\n([ \t]+)"/m);
	if (match) {
		return match[1].length;
	}
	// Check if it looks like pretty-printed JSON (has newlines between properties)
	if (content.includes("\n")) {
		return 2;
	}
	return undefined; // compact
}

/**
 * Rewrites absolute home directory paths in JSON content to portable {{HOME}} tokens.
 * Used when copying settings.json into the sync repo.
 *
 * Operates on parsed JSON values to avoid any interaction with JSON escaping.
 * Also normalizes Windows-style backslash separators to forward slashes in
 * {{HOME}}-prefixed paths for portable POSIX-style storage.
 *
 * @param content - The JSON file content to process
 * @param homeDir - The absolute path to the home directory to replace
 * @param fileName - Optional file name; `.toml` selects TOML-aware rewriting
 * @returns JSON content with home directory paths replaced by {{HOME}}
 */
export function rewritePathsForRepo(content: string, homeDir: string, fileName?: string): string {
	if (isToml(fileName)) return rewriteTomlForRepo(content, homeDir, fileName as string);
	try {
		const parsed = JSON.parse(content);
		const indent = detectIndent(content);

		// Build list of homeDir variants to replace (native, forward-slash)
		const variants = new Set<string>();
		variants.add(homeDir);
		if (homeDir.includes("\\")) {
			variants.add(homeDir.replaceAll("\\", "/"));
		}

		const rewritten = deepMapStrings(parsed, (s) => {
			let result = s;
			for (const variant of variants) {
				result = result.replaceAll(variant, "{{HOME}}");
			}
			// Normalize backslash path separators to forward slashes in
			// {{HOME}}-prefixed paths (Windows → POSIX portability).
			// e.g., {{HOME}}\.claude\hooks\test.js → {{HOME}}/.claude/hooks/test.js
			if (result.includes("{{HOME}}")) {
				result = result.replace(
					/\{\{HOME\}\}([^\s]*)/g,
					(_match, rest: string) => `{{HOME}}${rest.replaceAll("\\", "/")}`,
				);
			}
			return result;
		});

		const suffix = content.endsWith("\n") ? "\n" : "";
		return JSON.stringify(rewritten, null, indent) + suffix;
	} catch (err) {
		// Not valid JSON — fall back to plain string replacement with a warning
		const detail = err instanceof Error ? err.message : String(err);
		console.warn(
			`Warning: could not parse JSON for path rewriting, falling back to string replacement: ${detail}`,
		);
		return content.replaceAll(homeDir, "{{HOME}}");
	}
}

/**
 * Expands {{HOME}} tokens in JSON content to the local home directory path.
 * Used when applying settings.json from the sync repo to the local machine.
 *
 * Operates on parsed JSON values to avoid any interaction with JSON escaping.
 *
 * @param content - The JSON file content to process
 * @param homeDir - The absolute path to the local home directory
 * @returns JSON content with {{HOME}} tokens replaced by the home directory
 */
export function expandPathsForLocal(content: string, homeDir: string, fileName?: string): string {
	if (isToml(fileName)) return rewriteTomlForLocal(content, homeDir, fileName as string);
	try {
		const parsed = JSON.parse(content);
		const indent = detectIndent(content);

		const expanded = deepMapStrings(parsed, (s) => s.replaceAll("{{HOME}}", homeDir));

		const suffix = content.endsWith("\n") ? "\n" : "";
		return JSON.stringify(expanded, null, indent) + suffix;
	} catch (err) {
		// Not valid JSON — fall back to plain string replacement with a warning
		const detail = err instanceof Error ? err.message : String(err);
		console.warn(
			`Warning: could not parse JSON for path expansion, falling back to string replacement: ${detail}`,
		);
		return content.replaceAll("{{HOME}}", homeDir);
	}
}
