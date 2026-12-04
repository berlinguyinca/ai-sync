import * as fs from "node:fs/promises";
import * as path from "node:path";
import { mergeMarkdown, scanMarkdown, verifyMarkdown } from "./merge-markdown.js";
import type { RenderedFile } from "./render-rules.js";
import type { Policy } from "./schema.js";
import { type HarnessRender, writeOwned } from "./write.js";

/** A rules file holding text the policy did not produce (one line only, never more). */
export interface ForeignFile {
	path: string;
	firstLine: string;
}

export type ApplyOutcome =
	| { kind: "applied"; changed: string[] }
	| { kind: "foreign"; files: ForeignFile[] };

export interface ApplyOptions {
	dirs: Record<RenderedFile["harness"], string>;
	backupRoot: string;
	/** Non-rule files (permissions, hooks, ...); passed through to `writeOwned` incl. `merge`. */
	extraFiles?: HarnessRender["files"];
}

const key = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

function paragraphs(text: string): string[] {
	return text
		.replaceAll("\r\n", "\n")
		.split(/\n[ \t]*\n/)
		.map(key)
		.filter(Boolean);
}

/** Paragraphs of every rule body: already-imported text is not foreign. */
function knownParagraphs(policy: Policy, rendered: readonly RenderedFile[]): Set<string> {
	const known = new Set<string>();
	for (const r of policy.rules) for (const p of paragraphs(r.body)) known.add(p);
	for (const f of rendered) for (const p of paragraphs(f.content)) known.add(p);
	return known;
}

async function readIfExists(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

const firstLineOf = (text: string): string =>
	text
		.split("\n")
		.find((l) => l.trim() !== "")
		?.trim() ?? "";

const ownedIds = (f: RenderedFile): string[] =>
	scanMarkdown(f.content, "rendered rules").blocks.map((b) => b.id);

/**
 * Foreign = text outside `ai-sync:rule` markers that is not in the policy, or a marker block
 * whose id the policy no longer renders (writing would silently drop it). Blocks the policy
 * does render are owned and overwritten (previous content is backed up by `writeOwned`).
 */
function foreignIn(current: string, file: RenderedFile, known: Set<string>): string | null {
	const scan = scanMarkdown(current, file.relPath);
	const ids = new Set(ownedIds(file));
	const stray = scan.blocks.find((b) => !ids.has(b.id));
	if (stray) return firstLineOf(stray.body) || `<!-- ai-sync:rule ${stray.id} -->`;
	const loose = scan.outside.find((p) => !known.has(key(p)));
	return loose === undefined ? null : firstLineOf(loose);
}

type Planned = { file: string; rendered: RenderedFile; current: string | null };

/**
 * Writes the rendered rule files (and any `extraFiles`) via `writeOwned`. If any rules
 * file holds foreign content, nothing at all is written and the offenders are returned.
 * Every merge is dry-run first, so a malformed file aborts before the first write.
 * The caller must hold the sync lock.
 */
export async function applyPolicy(
	policy: Policy,
	rendered: readonly RenderedFile[],
	opts: ApplyOptions,
): Promise<ApplyOutcome> {
	const known = knownParagraphs(policy, rendered);
	const planned: Planned[] = [];
	const foreign: ForeignFile[] = [];
	for (const r of rendered) {
		const file = path.join(opts.dirs[r.harness], r.relPath);
		const current = await readIfExists(file);
		planned.push({ file, rendered: r, current });
		const first = current === null ? null : foreignIn(current, r, known);
		if (first !== null) foreign.push({ path: file, firstLine: first });
	}
	if (foreign.length > 0) return { kind: "foreign", files: foreign };
	for (const p of planned) {
		const ids = ownedIds(p.rendered);
		verifyMarkdown(p.current, mergeMarkdown(p.current, p.rendered.content, ids), ids);
	}
	const changed: string[] = [];
	const { backupRoot } = opts;
	for (const p of planned) {
		const owned = ownedIds(p.rendered);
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
