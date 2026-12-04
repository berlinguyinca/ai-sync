import * as fs from "node:fs/promises";
import * as path from "node:path";
import { mergeMarkdown, scanMarkdown, verifyMarkdown } from "./merge-markdown.js";
import type { RenderedFile } from "./render-rules.js";
import type { Policy } from "./schema.js";
import { type HarnessRender, writeOwned } from "./write.js";

/** A rules file that holds text the policy did not produce. Never carries more than one line. */
export interface ForeignFile {
	path: string;
	firstLine: string;
}

export type ApplyOutcome =
	| { kind: "applied"; changed: string[] }
	| { kind: "foreign"; files: ForeignFile[] };

export interface ApplyOptions {
	/** Absolute config dir per harness, as used for diff. */
	dirs: Record<RenderedFile["harness"], string>;
	/** Fresh per-run directory under `<state>/backups/policy`. */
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

/** Every paragraph of every rule body, so already-imported text is not treated as foreign. */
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

/**
 * Foreign = text outside `ai-sync:rule` markers that is not in the policy, or a marker block
 * whose id the policy no longer renders (writing would silently drop it). Blocks the policy
 * does render are owned and overwritten (previous content is backed up by `writeOwned`).
 */
function foreignIn(current: string, file: RenderedFile, known: Set<string>): string | null {
	const scan = scanMarkdown(current, file.relPath);
	const ids = new Set(scanMarkdown(file.content, "rendered rules").blocks.map((b) => b.id));
	const stray = scan.blocks.find((b) => !ids.has(b.id));
	if (stray) return firstLineOf(stray.body) || `<!-- ai-sync:rule ${stray.id} -->`;
	const loose = scan.outside.find((p) => !known.has(key(p)));
	return loose === undefined ? null : firstLineOf(loose);
}

interface Planned {
	file: string;
	rendered: RenderedFile;
	current: string | null;
}

async function detectForeign(
	policy: Policy,
	rendered: readonly RenderedFile[],
	dirs: ApplyOptions["dirs"],
): Promise<{ planned: Planned[]; foreign: ForeignFile[] }> {
	const known = knownParagraphs(policy, rendered);
	const planned: Planned[] = [];
	const foreign: ForeignFile[] = [];
	for (const r of rendered) {
		const file = path.join(dirs[r.harness], r.relPath);
		const current = await readIfExists(file);
		planned.push({ file, rendered: r, current });
		const first = current === null ? null : foreignIn(current, r, known);
		if (first !== null) foreign.push({ path: file, firstLine: first });
	}
	return { planned, foreign };
}

/** Dry-runs every merge so a malformed file aborts before the first write. */
function preflight(planned: readonly Planned[]): void {
	for (const p of planned) {
		const ids = scanMarkdown(p.rendered.content, "rendered rules").blocks.map((b) => b.id);
		const merged = mergeMarkdown(p.current, p.rendered.content, ids);
		verifyMarkdown(p.current, merged, ids);
	}
}

/**
 * Writes the rendered rule files (and any `extraFiles`) via `writeOwned`. If any rules
 * file holds foreign content, nothing at all is written and the offenders are returned.
 * The caller must hold the sync lock.
 */
export async function applyPolicy(
	policy: Policy,
	rendered: readonly RenderedFile[],
	opts: ApplyOptions,
): Promise<ApplyOutcome> {
	const { planned, foreign } = await detectForeign(policy, rendered, opts.dirs);
	if (foreign.length > 0) return { kind: "foreign", files: foreign };
	preflight(planned);
	const changed: string[] = [];
	for (const p of planned) {
		const owned = scanMarkdown(p.rendered.content, "rendered rules").blocks.map((b) => b.id);
		const res = await writeOwned({
			file: p.file,
			format: "markdown",
			owned,
			next: p.rendered.content,
			backupRoot: opts.backupRoot,
		});
		if (res.changed) changed.push(p.file);
	}
	for (const f of opts.extraFiles ?? []) {
		const { path: file, ...rest } = f;
		const res = await writeOwned({ ...rest, file, backupRoot: opts.backupRoot });
		if (res.changed) changed.push(f.path);
	}
	return { kind: "applied", changed };
}
