import { WriteError } from "./write-errors.js";

const OPEN = /^<!--\s*ai-sync:rule\s+([a-z0-9][a-z0-9._-]*)\s*-->\s*$/;
const CLOSE = /^<!--\s*\/ai-sync:rule\s*-->\s*$/;

interface Block {
	id: string;
	start: number;
	end: number; // exclusive line index
}

function splitLines(text: string): string[] {
	if (text === "") return [];
	return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** Marks lines inside fenced code blocks (markers there are example text, not markers). */
function fencedLines(lines: string[], what: string): boolean[] {
	let fence: string | null = null;
	const marked = lines.map((line) => {
		const m = FENCE.exec(line);
		if (fence === null) {
			if (m) fence = m[1] as string;
			return m !== null;
		}
		const close = m?.[1] as string | undefined;
		if (close?.[0] === fence[0] && close.length >= fence.length && line.trim() === close)
			fence = null;
		return true;
	});
	if (fence !== null) throw new WriteError(`${what}: unterminated code fence; refusing to write`);
	return marked;
}

/**
 * Finds marker blocks outside code fences. With `owned`, marker problems that
 * do not involve an owned id are ignored (not ours to police); without it
 * (generated content) every problem fails.
 */
function findBlocks(lines: string[], what: string, owned: string[] | null): Block[] {
	const blocks: Block[] = [];
	const fenced = fencedLines(lines, what);
	const mine = (id: string) => owned === null || owned.includes(id);
	let open: { id: string; start: number } | null = null;
	lines.forEach((line, i) => {
		if (fenced[i]) return;
		const o = OPEN.exec(line);
		if (o) {
			const id = o[1] as string;
			if (open && (mine(open.id) || mine(id)))
				throw new WriteError(`${what}: nested ai-sync:rule marker; refusing to write`);
			open = { id, start: i };
		} else if (CLOSE.test(line)) {
			if (!open) {
				if (owned === null)
					throw new WriteError(`${what}: stray closing ai-sync:rule marker; refusing to write`);
				return;
			}
			blocks.push({ id: open.id, start: open.start, end: i + 1 });
			open = null;
		}
	});
	const dangling = open as { id: string } | null;
	if (dangling && mine(dangling.id))
		throw new WriteError(`${what}: unterminated ai-sync:rule marker; refusing to write`);
	const ids = blocks.filter((b) => mine(b.id)).map((b) => b.id);
	if (new Set(ids).size !== ids.length) throw new WriteError(`${what}: duplicate ai-sync:rule id`);
	return blocks;
}

function nextBlocks(next: string, owned: string[]): Map<string, string[]> {
	const lines = splitLines(next);
	const blocks = findBlocks(lines, "next content", null);
	const inBlock = new Set<number>();
	const out = new Map<string, string[]>();
	for (const b of blocks) {
		if (!owned.includes(b.id)) throw new WriteError(`next content has non-owned block "${b.id}"`);
		out.set(b.id, lines.slice(b.start, b.end));
		for (let i = b.start; i < b.end; i++) inBlock.add(i);
	}
	if (lines.some((l, i) => !inBlock.has(i) && l.trim() !== "")) {
		throw new WriteError("next content has text outside ai-sync:rule blocks");
	}
	return out;
}

/** Replaces owned marker blocks in place; everything outside blocks is kept verbatim. */
export function mergeMarkdown(cur: string | null, next: string, owned: string[]): string {
	const fresh = nextBlocks(next, owned);
	const lines = splitLines(cur ?? "");
	const blocks = findBlocks(lines, "existing file", owned);
	const crlf = (cur ?? "").includes("\r\n");
	const eol = (l: string) => (crlf && !l.endsWith("\r") ? `${l}\r` : l);
	const out: string[] = [];
	const done = new Set<string>();
	let pos = 0;
	for (const b of blocks.filter((x) => owned.includes(x.id))) {
		out.push(...lines.slice(pos, b.start));
		const repl = fresh.get(b.id);
		if (repl) {
			out.push(...repl.map(eol));
			done.add(b.id);
		} else if (out.length > 0 && out[out.length - 1]?.trim() === "") {
			while (lines[b.end]?.trim() === "") b.end++;
		}
		pos = b.end;
	}
	out.push(...lines.slice(pos));
	for (const [id, repl] of fresh) {
		if (done.has(id)) continue;
		if (out.length > 0 && out[out.length - 1]?.trim() !== "") out.push(eol(""));
		out.push(...repl.map(eol));
	}
	if (out.length === 0) return "";
	const last = out.length - 1;
	out[last] = eol(out[last] as string);
	return `${out.join("\n")}\n`;
}

function residue(text: string, owned: string[], what: string): string[] {
	const lines = splitLines(text);
	const skip = new Set<number>();
	for (const b of findBlocks(lines, what, owned).filter((x) => owned.includes(x.id))) {
		for (let i = b.start; i < b.end; i++) skip.add(i);
	}
	return lines.filter((l, i) => !skip.has(i) && l.trim() !== "").map((l) => l.replace(/\r$/, ""));
}

/** Proves markers are balanced and all text outside owned blocks is unchanged. */
export function verifyMarkdown(cur: string | null, merged: string, owned: string[]): void {
	const after = residue(merged, owned, "merged content");
	const before = residue(cur ?? "", owned, "existing file");
	if (after.length !== before.length || after.some((l, i) => l !== before[i])) {
		throw new WriteError("merge would change text outside owned blocks; refusing to write");
	}
}

/** Paragraphs outside every marker block, plus every block with its id and body. */
export interface MarkdownScan {
	outside: string[];
	blocks: { id: string; body: string }[];
}

/**
 * Splits a rules file into marker blocks and the paragraphs around them. Strict: any
 * marker problem (nested, unterminated, stray close, bad fence) throws `WriteError`.
 */
export function scanMarkdown(text: string, what: string): MarkdownScan {
	const lines = splitLines(text).map((l) => l.replace(/\r$/, ""));
	const blocks = findBlocks(lines, what, null);
	const inBlock = new Set<number>();
	for (const b of blocks) for (let i = b.start; i < b.end; i++) inBlock.add(i);
	const outside = lines
		.filter((_, i) => !inBlock.has(i))
		.join("\n")
		.split(/\n[ \t]*\n/)
		.map((p) => p.replace(/^\n+|\n+$/g, ""))
		.filter((p) => p.trim() !== "");
	return {
		outside,
		blocks: blocks.map((b) => ({ id: b.id, body: lines.slice(b.start + 1, b.end - 1).join("\n") })),
	};
}
