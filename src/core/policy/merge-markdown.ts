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

function findBlocks(lines: string[], what: string): Block[] {
	const blocks: Block[] = [];
	let open: { id: string; start: number } | null = null;
	lines.forEach((line, i) => {
		const o = OPEN.exec(line);
		if (o) {
			if (open) throw new WriteError(`${what}: nested ai-sync:rule marker; refusing to write`);
			open = { id: o[1] as string, start: i };
		} else if (CLOSE.test(line)) {
			if (!open)
				throw new WriteError(`${what}: stray closing ai-sync:rule marker; refusing to write`);
			blocks.push({ id: open.id, start: open.start, end: i + 1 });
			open = null;
		}
	});
	if (open) throw new WriteError(`${what}: unterminated ai-sync:rule marker; refusing to write`);
	const ids = blocks.map((b) => b.id);
	if (new Set(ids).size !== ids.length) throw new WriteError(`${what}: duplicate ai-sync:rule id`);
	return blocks;
}

function nextBlocks(next: string, owned: string[]): Map<string, string[]> {
	const lines = splitLines(next);
	const blocks = findBlocks(lines, "next content");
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
	const blocks = findBlocks(lines, "existing file");
	const out: string[] = [];
	const done = new Set<string>();
	let pos = 0;
	for (const b of blocks.filter((x) => owned.includes(x.id))) {
		out.push(...lines.slice(pos, b.start));
		const repl = fresh.get(b.id);
		if (repl) {
			out.push(...repl);
			done.add(b.id);
		} else if (out.length > 0 && out[out.length - 1]?.trim() === "") {
			while (lines[b.end]?.trim() === "") b.end++;
		}
		pos = b.end;
	}
	out.push(...lines.slice(pos));
	for (const [id, repl] of fresh) {
		if (done.has(id)) continue;
		if (out.length > 0 && out[out.length - 1]?.trim() !== "") out.push("");
		out.push(...repl);
	}
	return out.length === 0 ? "" : `${out.join("\n")}\n`;
}

function residue(text: string, owned: string[], what: string): string[] {
	const lines = splitLines(text);
	const skip = new Set<number>();
	for (const b of findBlocks(lines, what).filter((x) => owned.includes(x.id))) {
		for (let i = b.start; i < b.end; i++) skip.add(i);
	}
	return lines.filter((l, i) => !skip.has(i) && l.trim() !== "");
}

/** Proves markers are balanced and all text outside owned blocks is unchanged. */
export function verifyMarkdown(cur: string | null, merged: string, owned: string[]): void {
	const after = residue(merged, owned, "merged content");
	const before = residue(cur ?? "", owned, "existing file");
	if (after.length !== before.length || after.some((l, i) => l !== before[i])) {
		throw new WriteError("merge would change text outside owned blocks; refusing to write");
	}
}
