import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { IngestResult } from "./ingest.js";
import type { StructuredReport } from "./ingest-structured.js";
import { mergeMarkdown, scanMarkdown, verifyMarkdown } from "./merge-markdown.js";
import type { RenderedFile } from "./render-rules.js";
import type { HarnessId, Policy } from "./schema.js";
import type { SkillApplyResult } from "./skills-apply.js";
import { type HarnessRender, planOwned, writeOwned } from "./write.js";

/** A rules file holding text the policy did not produce (one line only, never more). */
export interface ForeignFile {
	path: string;
	firstLine: string;
}

export type ApplyOutcome =
	| {
			kind: "applied";
			changed: string[];
			skipped?: HarnessId[];
			ingested?: IngestResult;
			structured?: StructuredReport;
			skills?: SkillApplyResult;
	  }
	| { kind: "foreign"; files: ForeignFile[] };

export interface ApplyOptions {
	dirs: Record<RenderedFile["harness"], string>;
	backupRoot: string;
	/** Non-rule files (permissions, hooks, ...); passed through to `writeOwned` incl. `merge`. */
	extraFiles?: HarnessRender["files"];
	/** Ids of deleted rules: their stale blocks are removed from the files (`writeOwned`). */
	retire?: readonly string[];
	/** Foreign text `planIngest` already handled (ingested, known or tombstoned): not foreign. */
	absorbed?: { paragraphs: ReadonlySet<string>; blockIds: ReadonlySet<string> };
}

export const key = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

function paragraphs(text: string): string[] {
	return text
		.replaceAll("\r\n", "\n")
		.split(/\n[ \t]*\n/)
		.map(key)
		.filter(Boolean);
}

export function knownParagraphs(policy: Policy, rendered: readonly RenderedFile[]): Set<string> {
	const known = new Set<string>();
	for (const r of policy.rules) for (const p of paragraphs(r.body)) known.add(p);
	for (const f of rendered) for (const p of paragraphs(f.content)) known.add(p);
	return known;
}

export async function readIfExists(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

const firstLineOf = (text: string): string =>
	(text.split("\n").find((l) => l.trim()) ?? "")
		.replaceAll(/\p{Cc}/gu, " ")
		.trim()
		.slice(0, 120);

const ownedIds = (f: RenderedFile): string[] =>
	scanMarkdown(f.content, "rendered rules").blocks.map((b) => b.id);

/**
 * Foreign = text outside markers that is not in the policy, or a marker block the policy no
 * longer renders. Rendered blocks are overwritten (`writeOwned` backs them up).
 */
function foreignIn(
	current: string,
	file: RenderedFile,
	known: Set<string>,
	absorbed: ApplyOptions["absorbed"],
): string | null {
	const scan = scanMarkdown(current, file.relPath);
	const ids = new Set([...ownedIds(file), ...(absorbed?.blockIds ?? [])]);
	const stray = scan.blocks.find((b) => !ids.has(b.id));
	if (stray) return firstLineOf(stray.body) || `<!-- ai-sync:rule ${stray.id} -->`;
	const loose = scan.outside.find((p) => !known.has(key(p)));
	return loose === undefined ? null : firstLineOf(loose);
}

type Planned = { file: string; rendered: RenderedFile; current: string | null };

/**
 * Writes the rendered rule files (and any `extraFiles`) via `writeOwned`. If any rules
 * file holds foreign content, nothing is written and the offenders are returned. After that
 * check, `writeOwned` runs file by file, so a later I/O failure can leave earlier files written.
 * Merges are dry-run first. The caller must hold the sync lock.
 */
export async function applyPolicy(
	policy: Policy,
	rendered: readonly RenderedFile[],
	opts: ApplyOptions,
): Promise<ApplyOutcome> {
	const known = knownParagraphs(policy, rendered);
	for (const p of opts.absorbed?.paragraphs ?? []) known.add(p);
	const planned: Planned[] = [];
	const foreign: ForeignFile[] = [];
	for (const r of rendered) {
		const file = path.join(opts.dirs[r.harness], r.relPath);
		const current = await readIfExists(file);
		planned.push({ file, rendered: r, current });
		const first = current === null ? null : foreignIn(current, r, known, opts.absorbed);
		if (first !== null) foreign.push({ path: file, firstLine: first });
	}
	if (foreign.length > 0) return { kind: "foreign", files: foreign };
	const ownedFor = (r: RenderedFile): string[] => [...ownedIds(r), ...(opts.retire ?? [])];
	for (const p of planned) {
		const ids = ownedFor(p.rendered);
		verifyMarkdown(p.current, mergeMarkdown(p.current, p.rendered.content, ids), ids);
	}
	// Dry-run every extra file before the first write so one bad file leaves all untouched.
	for (const { path: file, ...rest } of opts.extraFiles ?? []) await planOwned({ ...rest, file });
	const changed: string[] = [];
	const { backupRoot } = opts;
	for (const p of planned) {
		const owned = ownedFor(p.rendered);
		const next = p.rendered.content;
		if ((await writeOwned({ file: p.file, format: "markdown", owned, next, backupRoot })).changed) {
			changed.push(p.file);
		}
	}
	for (const { path: file, ...rest } of opts.extraFiles ?? []) {
		if ((await writeOwned({ ...rest, file, backupRoot })).changed) {
			changed.push(file);
		}
	}
	return { kind: "applied", changed };
}
