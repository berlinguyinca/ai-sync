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
class FenceTracker {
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

/** Comparison key: line endings, trailing spaces and blank-line runs ignored; case kept. */
export function normalizeText(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((l) => l.trimEnd())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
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

function resolveIncludePath(token: string, fromFile: string): string {
	if (token === "~" || token.startsWith("~/")) return path.join(os.homedir(), token.slice(1));
	return path.resolve(path.dirname(fromFile), token);
}

async function readFileReal(file: string): Promise<{ real: string; text: string } | null> {
	try {
		const real = await fs.realpath(file);
		if (!(await fs.stat(real)).isFile()) return null;
		return { real, text: await fs.readFile(real, "utf8") };
	} catch {
		return null;
	}
}

/**
 * Expands `@path` include lines (outside code fences) exactly once per source:
 * a file already expanded in this source, including via a cycle, is not expanded again.
 * An include that cannot be resolved stays in the text as a literal line.
 */
async function expandIncludes(text: string, file: string, st: IncludeState): Promise<string> {
	const fence = new FenceTracker();
	const out: string[] = [];
	for (const line of text.split("\n")) {
		const token = fence.inFence(line) ? undefined : INCLUDE.exec(line.trim())?.[1];
		if (token === undefined) {
			out.push(line);
			continue;
		}
		const target = await readFileReal(resolveIncludePath(token, file));
		if (target === null) {
			if (/[/.]/.test(token)) st.unmapped.push(`${st.origin}: unresolved include @${token}`);
			out.push(line);
			continue;
		}
		if (st.visited.has(target.real)) continue;
		st.visited.add(target.real);
		const expanded = await expandIncludes(target.text, target.real, st);
		if (expanded.trim() !== "") out.push(expanded.replace(/\n+$/, ""));
	}
	return out.join("\n");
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
 * Splits on level-2 headings (fence-aware). Text before the first `##` is kept as its own
 * unit, and an `ai-sync:rule` marker block (our own rendered output) is one unit with the
 * marker lines removed.
 */
function splitUnits(text: string): Unit[] {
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
		if (close > 0) {
			flush();
			cur = lines.slice(i + 1, close);
			flush();
			i = close;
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

function sameList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((x, i) => x === b[i]);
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
		const text = await expandIncludes(raw, src.path, { visited, unmapped, origin: src.path });
		result.push({ src, units: splitUnits(text) });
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
	const fragments: RuleFragment[] = prior.map((r, i) => {
		byKey.set(normalizeText(r.body), i);
		return r;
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
					const next = harnessesOf(new Set([...fm.harnesses, target]));
					if (!sameList(next, fm.harnesses)) {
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
