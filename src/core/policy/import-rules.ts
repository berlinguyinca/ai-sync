import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type HarnessId, type Rule, RuleFrontmatter } from "./schema.js";

/** Union import of existing rule files into policy rule fragments (spec §Bootstrap). */

export type RuleFragment = Rule;

export interface RuleSource {
	harness: HarnessId | "agent-rules";
	path: string;
}

export interface ImportReport {
	/** Ids of fragments added, or whose harness set grew, by this run. */
	merged: string[];
	/** One `<id> <- <harness> <path>` entry per occurrence that created no new fragment. */
	duplicatesCollapsed: string[];
	/** Things that could not be mapped (unreadable source, unresolved include). */
	unmapped: string[];
}

export interface ImportOptions {
	/** Provenance timestamp for new fragments; defaults to now. */
	now?: Date;
}

interface Unit {
	text: string;
}

interface Group {
	text: string;
	harnesses: Set<HarnessId | "all">;
	source: RuleSource["harness"];
	/** Labels of later occurrences, reported once the id is known. */
	dups: string[];
}

const HARNESS_ORDER: readonly HarnessId[] = ["claude", "codex", "opencode", "pi"];
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const INCLUDE = /^@([^\s@]\S*)$/;
const MARKER_OPEN = /^<!--\s*ai-sync:rule\s+[a-z0-9][a-z0-9._-]*\s*-->\s*$/;
const MARKER_CLOSE = /^<!--\s*\/ai-sync:rule\s*-->\s*$/;

/** Tracks fenced code blocks line by line; `## ` or `@x` inside a fence is plain text. */
export class FenceTracker {
	private open: { char: string; len: number } | null = null;

	/** Returns true when `line` is inside (or delimits) a fenced block. */
	inFence(line: string): boolean {
		const m = FENCE.exec(line);
		const run = m?.[1];
		if (this.open === null) {
			if (run === undefined) return false;
			this.open = { char: run.charAt(0), len: run.length };
			return true;
		}
		const closes =
			run !== undefined &&
			run.charAt(0) === this.open.char &&
			run.length >= this.open.len &&
			line.trim() === run;
		if (closes) this.open = null;
		return true;
	}
}

/**
 * Comparison key: line endings, trailing spaces and blank-line runs are ignored outside code
 * fences (inside them every character is significant); case is kept.
 * Rendered `{{HOME}}` substitution is not reversed, so text differing only by an expanded
 * home path stays a separate fragment.
 */
export function normalizeText(text: string): string {
	const fence = new FenceTracker();
	const out: string[] = [];
	let blanks = 0;
	for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
		if (fence.inFence(line)) {
			blanks = 0;
			out.push(line);
			continue;
		}
		const t = line.trimEnd();
		blanks = t === "" ? blanks + 1 : 0;
		if (blanks <= 1) out.push(t);
	}
	return out.join("\n").trim();
}

function hashOf(key: string, len: number): string {
	return createHash("sha256").update(key).digest("hex").slice(0, len);
}

function slugOf(text: string): string {
	const first = text.split("\n").find((l) => l.trim() !== "") ?? "";
	const slug = first
		.replace(/^\s*#+\s*/, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)
		.replace(/-+$/, "");
	return slug === "" ? "section" : slug;
}

interface IncludeState {
	visited: Set<string>;
	unmapped: string[];
	origin: string;
}

const MAX_INCLUDE_BYTES = 1024 * 1024;

function resolveIncludePath(token: string, fromFile: string): string {
	if (token === "~" || token.startsWith("~/")) return path.join(os.homedir(), token.slice(1));
	return path.resolve(path.dirname(fromFile), token);
}

type IncludeRead =
	| { kind: "ok"; real: string; text: string }
	| { kind: "missing" }
	| { kind: "unusable" };

async function readInclude(file: string): Promise<IncludeRead> {
	try {
		const real = await fs.realpath(file);
		const st = await fs.stat(real);
		if (!st.isFile()) return { kind: "missing" };
		if (st.size > MAX_INCLUDE_BYTES) return { kind: "unusable" };
		const text = await fs.readFile(real, "utf8");
		return text.includes("\u0000") ? { kind: "unusable" } : { kind: "ok", real, text };
	} catch {
		return { kind: "missing" };
	}
}

/** Index of the closing marker for an opening marker at `from`, or -1. */
function findMarkerClose(lines: string[], from: number): number {
	const fence = new FenceTracker();
	for (let i = from + 1; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (!fence.inFence(line) && MARKER_CLOSE.test(line.trim())) return i;
	}
	return -1;
}

/**
 * Resolves one include line to the units of the included file, spliced in place. An expanded
 * include is a hard unit boundary: it never merges with neighbouring text. A file already
 * expanded in this source (repeat or cycle) yields no units; an unresolvable, oversized or
 * binary include yields null so the caller keeps the line as literal text.
 */
async function includeUnits(token: string, file: string, st: IncludeState): Promise<Unit[] | null> {
	const target = await readInclude(resolveIncludePath(token, file));
	if (target.kind !== "ok") {
		if (target.kind === "unusable") {
			st.unmapped.push(`${st.origin}: include @${token} is too large or binary`);
		} else if (/[/.]/.test(token)) {
			st.unmapped.push(`${st.origin}: unresolved include @${token}`);
		}
		return null;
	}
	if (st.visited.has(target.real)) return [];
	st.visited.add(target.real);
	return unitsOf(target.text, target.real, st);
}

/**
 * Splits a file into units on level-2 headings (fence-aware), expanding `@path` includes once.
 * Text before the first `##` is its own unit, and an `ai-sync:rule` marker block (our own
 * rendered output) is one unit with the marker lines removed.
 */
async function unitsOf(text: string, file: string, st: IncludeState): Promise<Unit[]> {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	const units: Unit[] = [];
	let cur: string[] = [];
	const flush = (): void => {
		if (cur.join("\n").trim() !== "") units.push({ text: cur.join("\n") });
		cur = [];
	};
	const fence = new FenceTracker();
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (fence.inFence(line)) {
			cur.push(line);
			continue;
		}
		const close = MARKER_OPEN.test(line.trim()) ? findMarkerClose(lines, i) : -1;
		const token = INCLUDE.exec(line.trim())?.[1];
		const included = token === undefined ? null : await includeUnits(token, file, st);
		if (close > 0) {
			flush();
			cur = lines.slice(i + 1, close);
			flush();
			i = close;
		} else if (included !== null) {
			if (included.length > 0) {
				flush();
				units.push(...included);
			}
		} else if (line.startsWith("## ")) {
			flush();
			cur.push(line);
		} else {
			cur.push(line);
		}
	}
	flush();
	return units;
}

function harnessesOf(set: Set<HarnessId | "all">): Array<HarnessId | "all"> {
	if (set.has("all")) return ["all"];
	return HARNESS_ORDER.filter((h) => set.has(h));
}

/** Existing order is preserved; null when `target` adds nothing. */
function withTarget(
	current: ReadonlyArray<HarnessId | "all">,
	target: HarnessId | "all",
): Array<HarnessId | "all"> | null {
	if (current.includes("all") || current.includes(target)) return null;
	return target === "all" ? ["all"] : [...current, target];
}

function uniqueId(text: string, key: string, taken: Set<string>): string {
	const slug = slugOf(text);
	for (let len = 8; len <= 64; len += 4) {
		const id = `${slug}-${hashOf(key, len)}`;
		if (!taken.has(id)) return id;
	}
	throw new Error(`cannot derive a unique rule id for "${slug}"`);
}

async function collect(
	sources: RuleSource[],
	unmapped: string[],
): Promise<Array<{ src: RuleSource; units: Unit[] }>> {
	const result: Array<{ src: RuleSource; units: Unit[] }> = [];
	for (const src of sources) {
		let raw: string;
		try {
			raw = await fs.readFile(src.path, "utf8");
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") unmapped.push(`${src.path}: unreadable (${code ?? "error"})`);
			continue;
		}
		const visited = new Set<string>([await fs.realpath(src.path)]);
		const st = { visited, unmapped, origin: src.path };
		result.push({ src, units: await unitsOf(raw, src.path, st) });
	}
	return result;
}

/**
 * Builds rule fragments from existing rule files. Identical normalized text found in several
 * sources becomes one fragment whose `harnesses` is the union; text that differs in any way is
 * kept as a separate fragment. Merging with `existing` is a union where existing ids win.
 */
export async function importRules(
	sources: RuleSource[],
	existing: { rules: Rule[] } | null,
	opts: ImportOptions = {},
): Promise<{ fragments: RuleFragment[]; report: ImportReport }> {
	const report: ImportReport = { merged: [], duplicatesCollapsed: [], unmapped: [] };
	const prior = existing?.rules ?? [];
	const byKey = new Map<string, number>();
	const fragments: RuleFragment[] = structuredClone(prior);
	fragments.forEach((r, i) => {
		const key = normalizeText(r.body);
		if (!byKey.has(key)) byKey.set(key, i);
	});
	const taken = new Set(fragments.map((f) => f.frontmatter.id));
	const addedAt = (opts.now ?? new Date()).toISOString();
	const grown = new Set<number>();
	const fresh = new Map<string, Group>();

	for (const { src, units } of await collect(sources, report.unmapped)) {
		const target: HarnessId | "all" = src.harness === "agent-rules" ? "all" : src.harness;
		for (const unit of units) {
			const key = normalizeText(unit.text);
			const idx = byKey.get(key);
			const group = fresh.get(key);
			const label = `${src.harness} ${src.path}`;
			if (idx !== undefined) {
				const fm = fragments[idx]?.frontmatter;
				if (fm !== undefined) {
					const next = withTarget(fm.harnesses, target);
					if (next !== null) {
						fm.harnesses = next;
						grown.add(idx);
					}
					report.duplicatesCollapsed.push(`${fm.id} <- ${label}`);
				}
			} else if (group !== undefined) {
				group.harnesses.add(target);
				group.dups.push(label);
			} else {
				fresh.set(key, {
					text: unit.text.replace(/\r\n?/g, "\n").trim(),
					harnesses: new Set([target]),
					source: src.harness,
					dups: [],
				});
			}
		}
	}

	for (const idx of grown) {
		const id = fragments[idx]?.frontmatter.id;
		if (id !== undefined) report.merged.push(id);
	}
	for (const [key, g] of fresh) {
		const id = uniqueId(g.text, key, taken);
		taken.add(id);
		fragments.push({
			frontmatter: RuleFrontmatter.parse({
				id,
				harnesses: harnessesOf(g.harnesses),
				provenance: { source: `import:${g.source}`, addedAt },
			}),
			body: g.text,
		});
		report.merged.push(id);
		for (const label of g.dups) report.duplicatesCollapsed.push(`${id} <- ${label}`);
	}
	return { fragments, report };
}
