import { parse, stringify } from "smol-toml";
import { assertForeignKeysUnchanged } from "./merge-json.js";
import { isPlainObject, type PlainObject, WriteError } from "./write-errors.js";

/** A run of lines `[start, end)` belonging to one top-level key (a table or a root statement). */
interface Span {
	key: string;
	table: boolean;
	start: number;
	end: number;
}

interface ScanState {
	depth: number;
	multi: '"""' | "'''" | null;
}

function skipQuoted(line: string, from: number, quote: string): number {
	let i = from + 1;
	while (i < line.length && line[i] !== quote) i += quote === '"' && line[i] === "\\" ? 2 : 1;
	return i + 1;
}

function scanMulti(line: string, from: number, st: ScanState): number {
	const multi = st.multi as string;
	let i = from;
	while (i < line.length) {
		if (multi === '"""' && line[i] === "\\") i += 2;
		else if (line.startsWith(multi, i)) {
			st.multi = null;
			return i + 3;
		} else i++;
	}
	return i;
}

/** Advances the string/bracket state across one line. */
function scanLine(line: string, st: ScanState): void {
	let i = 0;
	while (i < line.length) {
		if (st.multi) {
			i = scanMulti(line, i, st);
			continue;
		}
		const ch = line[i] as string;
		if (ch === "#") return;
		if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
			st.multi = line.slice(i, i + 3) as ScanState["multi"];
			i += 3;
		} else if (ch === '"' || ch === "'") i = skipQuoted(line, i, ch);
		else {
			if (ch === "[" || ch === "{") st.depth++;
			else if (ch === "]" || ch === "}") st.depth--;
			i++;
		}
	}
}

function firstKey(text: string): string {
	const key = Object.keys(parseTomlObject(text.replaceAll("\r", ""), "existing file"))[0];
	if (key === undefined) throw new WriteError("could not determine TOML key");
	return key;
}

function isBlankOrComment(line: string): boolean {
	const t = line.trim();
	return t === "" || t.startsWith("#");
}

/** Splits the document into spans keyed by their top-level key. */
function findSpans(lines: string[]): { spans: Span[]; firstHeader: number } {
	const spans: Span[] = [];
	let firstHeader = lines.length;
	let table: Span | null = null;
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] as string;
		if (isBlankOrComment(line)) {
			i++;
			continue;
		}
		if (line.trim().startsWith("[")) {
			firstHeader = Math.min(firstHeader, i);
			table = { key: firstKey(line), table: true, start: i, end: i + 1 };
			spans.push(table);
			i++;
			continue;
		}
		const start = i;
		const st: ScanState = { depth: 0, multi: null };
		do scanLine(lines[i++] as string, st);
		while (i < lines.length && (st.depth > 0 || st.multi));
		if (table) table.end = i;
		else
			spans.push({ key: firstKey(lines.slice(start, i).join("\n")), table: false, start, end: i });
	}
	return { spans, firstHeader };
}

const isTableLike = (v: unknown): boolean =>
	isPlainObject(v) || (Array.isArray(v) && v.length > 0 && v.every(isPlainObject));

function render(key: string, value: unknown): string[] {
	try {
		return stringify({ [key]: value })
			.trimEnd()
			.split("\n");
	} catch (err) {
		throw new WriteError(`cannot render "${key}" as TOML: ${(err as Error).message}`);
	}
}

const MAX_SETTLE_PASSES = 6;

/**
 * Replaces only owned top-level keys and tables, leaving all other text verbatim.
 * The result is a fixed point of the merge: layout never depends on whether or
 * where owned content sat before, so writing the same input twice is a no-op.
 */
export function mergeToml(cur: string | null, next: PlainObject, owned: string[]): string {
	let prev = cur;
	let out = mergeOnce(prev, next, owned);
	for (let pass = 0; out !== prev; pass++) {
		if (pass >= MAX_SETTLE_PASSES)
			throw new WriteError("TOML layout did not settle; refusing to write");
		prev = out;
		out = mergeOnce(prev, next, owned);
	}
	return out;
}

function mergeOnce(cur: string | null, next: PlainObject, owned: string[]): string {
	const text = cur ?? "";
	if (text.trim() !== "") parseTomlObject(text, "existing file");
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const trailing = text.endsWith("\n");
	const lines = text === "" ? [] : (trailing ? text.slice(0, -1) : text).split("\n");
	const { spans, firstHeader } = findSpans(lines);
	const ownedSpans = spans.filter((s) => owned.includes(s.key));
	const skip = removalMask(lines, ownedSpans);
	const present = owned.filter((k) => next[k] !== undefined);
	const rootLines = present.filter((k) => !isTableLike(next[k])).flatMap((k) => render(k, next[k]));
	const tableBlocks = present.filter((k) => isTableLike(next[k])).map((k) => render(k, next[k]));
	const firstTable = ownedSpans.find((s) => s.table)?.start;
	const sep = eol === "\r\n" ? "\r" : "";
	const fix = (b: string[]) => b.map((l) => `${l}${sep}`);
	const ins = {
		sep,
		rootLines: fix(rootLines),
		tableBlocks: tableBlocks.map(fix),
		firstTable,
		firstHeader,
	};
	const out = assemble(lines, skip, ins);
	if (tailRemoved(lines, skip)) while (isBlank(out[out.length - 1])) out.pop();
	const inserted = rootLines.length > 0 || tableBlocks.length > 0;
	if (out.length === 0) return "";
	if (!trailing && !inserted) return out.join("\n");
	const last = out[out.length - 1] as string;
	return `${out.join("\n")}${eol === "\r\n" && !last.endsWith("\r") ? "\r" : ""}\n`;
}

const isBlank = (l: string | undefined): boolean => l !== undefined && l.trim() === "";

/** True when the last non-blank original line was removed, leaving blank lines dangling. */
function tailRemoved(lines: string[], skip: boolean[]): boolean {
	let last = lines.length - 1;
	while (last >= 0 && isBlank(lines[last])) last--;
	return last >= 0 && skip[last] === true;
}

function removalMask(lines: string[], ownedSpans: Span[]): boolean[] {
	const skip = lines.map(() => false);
	for (const s of ownedSpans) {
		let end = s.end;
		const detached = s.start === 0 || (lines[s.start - 1] as string).trim() === "";
		while (detached && end < lines.length && (lines[end] as string).trim() === "") end++;
		for (let i = s.start; i < end; i++) skip[i] = true;
	}
	return skip;
}

interface Insertions {
	rootLines: string[];
	tableBlocks: string[][];
	firstTable: number | undefined;
	firstHeader: number;
	/** Blank-line text: "" for LF files, "\r" for CRLF files. */
	sep: string;
}

function assemble(lines: string[], skip: boolean[], ins: Insertions): string[] {
	let rootAt = ins.firstHeader;
	while (rootAt > 0 && (lines[rootAt - 1] as string).trim() === "") rootAt--;
	const tables = ins.tableBlocks.flatMap((b, n) => (n === 0 ? b : [ins.sep, ...b]));
	const out: string[] = [];
	const emit = (block: string[], sep: boolean) => {
		if (block.length === 0) return;
		if (sep && out.length > 0 && (out[out.length - 1] as string).trim() !== "") out.push(ins.sep);
		out.push(...block);
	};
	const tableAt = ins.firstTable ?? lines.length;
	for (let i = 0; i <= lines.length; i++) {
		if (i === rootAt) {
			emit(ins.rootLines, false);
			let j = i;
			while (skip[j]) j++;
			const next = lines[j];
			if (ins.rootLines.length > 0 && next !== undefined && next.trim() !== "") out.push(ins.sep);
		}
		if (i === tableAt) emitTables(out, tables, i < lines.length, ins.sep);
		if (i < lines.length && !skip[i]) out.push(lines[i] as string);
	}
	return out;
}

function emitTables(out: string[], tables: string[], more: boolean, sep: string): void {
	if (tables.length === 0) return;
	if (out.length > 0 && (out[out.length - 1] as string).trim() !== "") out.push(sep);
	out.push(...tables);
	if (more) out.push(sep);
}

/** Re-parses `merged` and proves every non-owned key is unchanged. */
export function verifyToml(cur: string | null, merged: string, owned: string[]): void {
	const after = parseTomlObject(merged, "merged content");
	const before = cur === null || cur.trim() === "" ? {} : parseTomlObject(cur, "existing file");
	assertForeignKeysUnchanged(before, after, owned);
}

export function parseTomlObject(text: string, what: string): PlainObject {
	try {
		return parse(text);
	} catch (err) {
		throw new WriteError(`${what} is not valid TOML (${(err as Error).message.split("\n")[0]})`);
	}
}
