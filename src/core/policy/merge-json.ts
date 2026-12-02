import { isDeepStrictEqual } from "node:util";
import { applyEdits, type FormattingOptions, modify, type ParseError, parse } from "jsonc-parser";
import { isPlainObject, type PlainObject, WriteError } from "./write-errors.js";

const BOM = "\uFEFF";
const stripBom = (text: string): string => (text.startsWith(BOM) ? text.slice(1) : text);

function formattingFor(cur: string): FormattingOptions {
	const eol = cur.includes("\r\n") ? "\r\n" : "\n";
	const indent = cur.match(/^([ \t]+)\S/m)?.[1];
	if (indent?.startsWith("\t")) return { insertSpaces: false, tabSize: 1, eol };
	return { insertSpaces: true, tabSize: indent?.length ?? 2, eol };
}

/** Parses JSON (comments and trailing commas tolerated); throws WriteError when malformed or not an object. */
export function parseJsonObject(text: string, what: string): PlainObject {
	const errors: ParseError[] = [];
	const value: unknown = parse(stripBom(text), errors, { allowTrailingComma: true });
	if (errors.length > 0) throw new WriteError(`${what} is not valid JSON; refusing to overwrite`);
	if (!isPlainObject(value))
		throw new WriteError(`${what} is not a JSON object; refusing to overwrite`);
	return value;
}

/**
 * Replaces only the owned top-level keys, editing the text in place so
 * comments, key order, indentation and the trailing newline survive.
 */
export function mergeJson(cur: string | null, next: PlainObject, owned: string[]): string {
	if (cur === null || cur.trim() === "") {
		const pick: PlainObject = {};
		for (const key of owned) if (next[key] !== undefined) pick[key] = next[key];
		if (cur === null && Object.keys(pick).length === 0) return "";
		return `${JSON.stringify(pick, null, 2)}\n`;
	}
	const bom = cur.startsWith(BOM);
	const body = stripBom(cur);
	const existing = parseJsonObject(body, "existing file");
	const formattingOptions = formattingFor(body);
	let text = body;
	for (const key of owned) {
		const value = next[key];
		if (isDeepStrictEqual(existing[key], value)) continue;
		text = applyEdits(text, modify(text, [key], value, { formattingOptions }));
	}
	return bom ? BOM + text : text;
}

/** Re-parses `merged` and proves every non-owned key is unchanged. */
export function verifyJson(cur: string | null, merged: string, owned: string[]): void {
	const after = parseJsonObject(merged, "merged content");
	const before = cur === null || cur.trim() === "" ? {} : parseJsonObject(cur, "existing file");
	assertForeignKeysUnchanged(before, after, owned);
}

export function assertForeignKeysUnchanged(
	before: PlainObject,
	after: PlainObject,
	owned: string[],
): void {
	const own = new Set(owned);
	const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
	for (const key of keys) {
		if (own.has(key)) continue;
		if (!isDeepStrictEqual(before[key], after[key])) {
			throw new WriteError(`merge would change non-owned key "${key}"; refusing to write`);
		}
	}
}
