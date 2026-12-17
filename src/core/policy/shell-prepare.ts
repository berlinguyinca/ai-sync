/**
 * Shell-syntax normalisation for the deny-floor matcher (issue #478).
 * The embedded port in harness/pi.ts mirrors this file; tests/core/policy/harness/pi.test.ts
 * asserts parity. Pure string handling, nothing here executes anything.
 */

/** Brace groups expanding to more words than this are unresolvable: treated as hostile. */
const BRACE_CAP = 64;
/**
 * A word with more unquoted `{` than this is not scanned: every opener rescans the word for its
 * closer, so thousands of them cost quadratic time. Treated as hostile (OVERFLOW), fail closed.
 */
const MAX_BRACE_OPENS = 128;
/** More heredoc openers than this are unresolvable (each rescans the rest): throws, fail closed. */
const MAX_HEREDOCS = 64;
/** Stands in for a word whose brace expansion exceeded the cap; floor matchers deny it. */
export const OVERFLOW = "\u0000overflow";
const OPERATOR_CHARS = ";&|()";

/** Index of the `}` closing the parameter expansion that opens at `open` (a `$`), nesting counted. */
function paramEnd(word: string, open: number): number {
	let depth = 0;
	let quote: string | null = null;
	for (let i = open + 1; i < word.length; i++) {
		const c = word[i] as string;
		if (quote !== null) {
			if (c === quote) quote = null;
			else if (quote === '"' && c === "\\") i++;
		} else if (c === "\\") i++;
		else if (c === "'" || c === '"') quote = c;
		else if (c === "{") depth++;
		else if (c === "}" && --depth === 0) return i;
	}
	return word.length - 1;
}

/** Operator characters that may follow the name in a parameter expansion of HOME. */
const HOME_OPERATOR = /^[:#%/,^@+=?[\\-]/;

/**
 * `${HOME:-x}`, `${HOME:0}`, `${HOME#x}` ... may all yield the home directory: present every
 * such form as plain `${HOME}` so the root/home check sees it (fail closed). Single-quoted
 * text is literal and left alone.
 */
function normalizeHomeExpansions(word: string): string {
	let out = "";
	let quote: string | null = null;
	for (let i = 0; i < word.length; i++) {
		const c = word[i] as string;
		if (quote === "'") {
			if (c === "'") quote = null;
		} else if (c === "\\") {
			out += c + (word[i + 1] ?? "");
			i++;
			continue;
		} else if (c === "'" || c === '"') quote = quote === '"' && c === '"' ? null : (quote ?? c);
		else if (
			c === "$" &&
			word.startsWith("{HOME", i + 1) &&
			HOME_OPERATOR.test(word[i + 6] ?? "")
		) {
			out += "$" + "{HOME}";
			i = paramEnd(word, i);
			continue;
		}
		out += c;
	}
	return out;
}

/** End index of the closing brace matching the opener at `open`, plus the top-level commas. */
function braceGroup(word: string, open: number): { end: number; commas: number[] } | null {
	const commas: number[] = [];
	let depth = 0;
	let quote: string | null = null;
	for (let i = open; i < word.length; i++) {
		const c = word[i] as string;
		if (quote !== null) {
			if (c === quote) quote = null;
			else if (quote === '"' && c === "\\") i++;
		} else if (c === "\\") i++;
		else if (c === "'" || c === '"') quote = c;
		else if (c === "$" && word[i + 1] === "{") i = paramEnd(word, i);
		else if (c === "{" && word[i - 1] !== "$") depth++;
		else if (c === "}" && depth > 0 && --depth === 0) return { end: i, commas };
		else if (c === "," && depth === 1) commas.push(i);
	}
	return null;
}

/** True when the raw word holds more than MAX_BRACE_OPENS unquoted `{` (one linear pass). */
function tooManyBraceOpens(word: string): boolean {
	let opens = 0;
	let quote: string | null = null;
	for (let i = 0; i < word.length; i++) {
		const c = word[i] as string;
		if (quote !== null) {
			if (c === quote) quote = null;
			else if (quote === '"' && c === "\\") i++;
		} else if (c === "\\") i++;
		else if (c === "'" || c === '"') quote = c;
		else if (c === "$" && word[i + 1] === "{") i = paramEnd(word, i);
		else if (c === "{" && ++opens > MAX_BRACE_OPENS) return true;
	}
	return false;
}

/** Bash brace expansion on raw (still quoted) word text; null when it exceeds BRACE_CAP. */
function expandBraces(word: string): string[] | null {
	let quote: string | null = null;
	for (let i = 0; i < word.length; i++) {
		const c = word[i] as string;
		if (quote !== null) {
			if (c === quote) quote = null;
			else if (quote === '"' && c === "\\") i++;
		} else if (c === "\\") i++;
		else if (c === "'" || c === '"') quote = c;
		else if (c === "$" && word[i + 1] === "{") i = paramEnd(word, i);
		else if (c === "{" && word[i - 1] !== "$") {
			const group = braceGroup(word, i);
			if (group === null || group.commas.length === 0) continue;
			const cuts = [i, ...group.commas, group.end];
			const out: string[] = [];
			for (let k = 0; k + 1 < cuts.length; k++) {
				const alt = word.slice((cuts[k] as number) + 1, cuts[k + 1]);
				const more = expandBraces(word.slice(0, i) + alt + word.slice(group.end + 1));
				if (more === null) return null;
				out.push(...more);
				if (out.length > BRACE_CAP) return null;
			}
			return out;
		}
	}
	return [word];
}

const ANSI_SIMPLE: Record<string, string> = {
	n: "\n",
	t: "\t",
	r: "\r",
	a: "\x07",
	b: "\b",
	e: "\x1b",
	E: "\x1b",
	f: "\f",
	v: "\v",
	"\\": "\\",
	"'": "'",
	'"': '"',
	"?": "?",
};

/** Decode the body of an ANSI-C quoted string. */
function decodeAnsiC(body: string): string {
	const escapeRe = /\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|[\s\S])/g;
	return body.replace(escapeRe, (whole: string, e: string) => {
		const simple = ANSI_SIMPLE[e];
		if (simple !== undefined) return simple;
		if (/^[xuU]/.test(e)) {
			return String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(e.slice(1), 16)));
		}
		if (/^[0-7]/.test(e)) return String.fromCharCode(Number.parseInt(e, 8) & 0xff);
		return whole;
	});
}

/** Index of the closing quote of the quoted run starting after `open` (or the string end). */
function closingQuote(command: string, open: number, escapes: boolean): number {
	const q = command[open] as string;
	let j = open + 1;
	while (j < command.length && command[j] !== q) {
		j += escapes && command[j] === "\\" ? 2 : 1;
	}
	return Math.min(j, command.length);
}

/**
 * A heredoc body is shell input for a stdin-reading command: also present it as a here-string
 * (`cmd <<< 'body'`), and keep the body lines as statements (the body may hold substitutions).
 */
function rewriteHeredocs(command: string): string {
	const re = /<<-?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/g;
	let out = "";
	let pos = 0;
	let openers = 0;
	for (let m = re.exec(command); m !== null; m = re.exec(command)) {
		if (++openers > MAX_HEREDOCS) throw new Error("too many heredocs");
		if (m.index < pos || (m.index > 0 && command[m.index - 1] === "<")) continue;
		const delim = (m[1] ?? m[2] ?? m[3]) as string;
		const eol = command.indexOf("\n", re.lastIndex);
		if (eol < 0) continue;
		const lines = command.slice(eol + 1).split("\n");
		const end = lines.findIndex((l) => l.trim() === delim);
		if (end < 0) continue;
		const body = lines.slice(0, end).join("\n");
		const quoted = `'${body.replace(/'/g, "'\\''")}'`;
		out += `${command.slice(pos, m.index)}<<< ${quoted}${command.slice(re.lastIndex, eol)}\n${body}\n`;
		pos = eol + 1 + lines.slice(0, end + 1).join("\n").length;
		re.lastIndex = pos;
	}
	return pos === 0 ? command : out + command.slice(pos);
}

/**
 * Rewrite a command into the plain-quoting subset the tokenizers understand: `#` starts a
 * comment only at the start of a word, ANSI-C quoted strings are decoded, and brace groups
 * are expanded (as bash does before quote removal). Unresolvable groups become OVERFLOW.
 */
export function prepare(source: string): string {
	const command = rewriteHeredocs(source);
	const out: string[] = [];
	let word = "";
	let inWord = false;
	let skip = false; // the word after a redirection operator is its target, not an argument
	const endWord = (): void => {
		if (!inWord) return;
		const expanded = tooManyBraceOpens(word) ? null : expandBraces(normalizeHomeExpansions(word));
		if (!skip || word.includes("\x60")) out.push(expanded === null ? OVERFLOW : expanded.join(" "));
		skip = false;
		word = "";
		inWord = false;
	};
	for (let i = 0; i < command.length; i++) {
		const c = command[i] as string;
		if (c === "$" && command[i + 1] === "'") {
			const end = closingQuote(command, i + 1, true);
			const decoded = decodeAnsiC(command.slice(i + 2, end));
			word += `'${decoded.replace(/'/g, "'\\''")}'`;
			inWord = true;
			i = end;
		} else if (c === "$" && command[i + 1] === '"') {
			// locale quoting $"..." is plain double quoting: drop the `$`, the quote follows
		} else if (c === "'" || c === '"') {
			const end = closingQuote(command, i, c === '"');
			const raw = command.slice(i, end + 1);
			word += c === '"' ? raw.replace(/\\\r?\n/g, "") : raw;
			inWord = true;
			i = end;
		} else if (c === "\\" && /^\r?\n/.test(command.slice(i + 1, i + 3))) {
			i += command[i + 1] === "\r" ? 2 : 1;
		} else if (c === "\\") {
			word += c + (command[i + 1] ?? "");
			inWord = true;
			i++;
		} else if (c === "<" && command.startsWith("<(", i)) {
			// process substitution: its output is a file the command reads, so keep the body
			endWord();
			skip = false;
			out.push(" <( ");
			i += 1;
		} else if (c === "<" && command.startsWith("<<<", i)) {
			// here-string: its word is shell input, so it stays visible to the matcher
			if (/^[0-9]+$/.test(word)) word = "";
			if (word === "") inWord = false;
			endWord();
			skip = false;
			out.push(" <<< ");
			i += 2;
		} else if (c === "<" || c === ">") {
			if (/^[0-9]+$/.test(word)) word = ""; // fd number
			if (word === "") inWord = false;
			endWord();
			skip = true;
			out.push(" ");
			if (command[i + 1] === "&" || (c === ">" && command[i + 1] === "|")) i++;
		} else if (c === "&" && command[i + 1] === ">") {
			endWord();
		} else if (c === "#" && !inWord && out[out.length - 1] !== ")") {
			while (i + 1 < command.length && command[i + 1] !== "\n") i++;
		} else if (c === "#") {
			word += "\\#";
			inWord = true;
		} else if (/\s/.test(c) || OPERATOR_CHARS.includes(c)) {
			endWord();
			if (c !== " " && c !== "\t") skip = false;
			out.push(c);
		} else {
			word += c;
			inWord = true;
		}
	}
	endWord();
	return out.join("");
}
