import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { RenderedFile } from "./render-rules.js";
import type { HarnessId, Unsupported } from "./schema.js";

export type DiffStatus = "in-sync" | "differs" | "missing" | "unsupported" | "skipped";

/** One comparison result. Carries paths and fragment ids only, never file content. */
export interface DiffItem {
	harness: HarnessId;
	path: string;
	status: DiffStatus;
	ids?: string[];
	reason?: string;
}

export interface PolicyDiffReport {
	items: DiffItem[];
}

/** Config dir of each harness relative to HOME (mirrors src/platform/paths.ts defaults). */
const HARNESS_DIRS: Record<HarnessId, readonly string[]> = {
	claude: [".claude"],
	codex: [".codex"],
	opencode: [".config", "opencode"],
	pi: [".pi", "agent"],
};

const BLOCK_PATTERN =
	/<!-- ai-sync:rule ([a-z0-9][a-z0-9._-]*) -->\n([\s\S]*?)\n<!-- \/ai-sync:rule -->/g;

function harnessDir(home: string, harness: HarnessId): string {
	return path.join(home, ...HARNESS_DIRS[harness]);
}

function parseFragments(text: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const m of text.matchAll(BLOCK_PATTERN)) out.set(m[1] as string, m[2] as string);
	return out;
}

async function readIfExists(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function dirExists(dir: string): Promise<boolean> {
	try {
		return (await fs.stat(dir)).isDirectory();
	} catch {
		return false;
	}
}

/** Ids whose rendered fragment is missing or different on disk, plus stale on-disk ids. */
function changedIds(next: Map<string, string>, disk: Map<string, string>): string[] {
	const ids = new Set<string>();
	for (const [id, body] of next) if (disk.get(id) !== body) ids.add(id);
	for (const id of disk.keys()) if (!next.has(id)) ids.add(id);
	return [...ids].sort();
}

function compare(file: RenderedFile, disk: string | null): DiffItem {
	const base = { harness: file.harness, path: file.relPath };
	const next = parseFragments(file.content);
	if (disk === null) {
		if (file.content === "") return { ...base, status: "in-sync" };
		return { ...base, status: "missing", ids: [...next.keys()] };
	}
	if (next.size === 0 && parseFragments(disk).size === 0) {
		return { ...base, status: disk === file.content ? "in-sync" : "differs" };
	}
	const ids = changedIds(next, parseFragments(disk));
	return ids.length === 0 ? { ...base, status: "in-sync" } : { ...base, status: "differs", ids };
}

async function diffFile(file: RenderedFile, home: string): Promise<DiffItem> {
	const dir = harnessDir(home, file.harness);
	if (!(await dirExists(dir))) {
		return {
			harness: file.harness,
			path: file.relPath,
			status: "skipped",
			reason: "harness config dir not found",
		};
	}
	return compare(file, await readIfExists(path.join(dir, file.relPath)));
}

/**
 * Compares rendered policy files with what is on disk under `home`.
 * Only marker-owned fragments are compared, so user content outside them never differs.
 */
export async function diffPolicy(
	files: readonly RenderedFile[],
	unsupported: readonly Unsupported[],
	home: string,
): Promise<PolicyDiffReport> {
	const items: DiffItem[] = [];
	for (const f of files) items.push(await diffFile(f, home));
	for (const u of unsupported) {
		items.push({ harness: u.harness, path: u.id, status: "unsupported", reason: u.reason });
	}
	return { items };
}

/** 0 when every item is in-sync, skipped or unsupported; otherwise 1. */
export function diffExitCode(report: PolicyDiffReport): 0 | 1 {
	const ok: ReadonlySet<DiffStatus> = new Set(["in-sync", "skipped", "unsupported"]);
	return report.items.every((i) => ok.has(i.status)) ? 0 : 1;
}
