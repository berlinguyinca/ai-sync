import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Environment } from "./environment.js";

/**
 * Names of backup directories that installers leave inside a skills dir
 * (`foo.bak`, `foo.pre-abc1234.bak`). Requires a leading dot so real skills such
 * as `pre-commit` or `foo-pre-release` never match.
 */
export const BACKUP_DIR_RE = /\.(bak|pre-[0-9a-f]{7,})(\.|$)/;

/** Skill directories of one environment: `skills/` plus its slash-command subdir. */
export function skillDirsOf(env: Environment): string[] {
	const subs = new Set<string>(["skills"]);
	const extra = env.getSkillsSubdir();
	if (extra) subs.add(extra);
	return [...subs].map((s) => path.join(env.getConfigDir(), s));
}

/** True if `p` (following symlinks) is a directory; broken links are false. */
async function pointsToDir(p: string): Promise<boolean> {
	try {
		return (await fs.stat(p)).isDirectory();
	} catch {
		return false;
	}
}

/** Backup dirs directly under one environment's skill dirs (absolute, sorted). */
export async function findEnvSkillBackups(env: Environment): Promise<string[]> {
	const found: string[] = [];
	for (const dir of skillDirsOf(env)) {
		let entries: import("node:fs").Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			continue; // missing or unreadable skills dir: nothing to report
		}
		for (const e of entries) {
			if (!BACKUP_DIR_RE.test(e.name)) continue;
			const full = path.join(dir, e.name);
			if (e.isDirectory() || (e.isSymbolicLink() && (await pointsToDir(full)))) found.push(full);
		}
	}
	return found.sort();
}

export async function findSkillBackups(envs: Environment[]): Promise<string[]> {
	const all: string[] = [];
	for (const env of envs) all.push(...(await findEnvSkillBackups(env)));
	return [...new Set(all)].sort();
}

async function sha256(file: string): Promise<string> {
	return createHash("sha256")
		.update(await fs.readFile(file))
		.digest("hex");
}

async function snapshot(root: string): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const visit = async (dir: string): Promise<void> => {
		for (const e of await fs.readdir(dir, { withFileTypes: true })) {
			const full = path.join(dir, e.name);
			const rel = path.relative(root, full);
			const st = await fs.lstat(full);
			if (st.isSymbolicLink()) out.set(rel, `l:${await fs.readlink(full)}`);
			else if (st.isDirectory()) {
				out.set(rel, "d");
				await visit(full);
			} else out.set(rel, `f:${st.size}:${await sha256(full)}`);
		}
	};
	await visit(root);
	return out;
}

/** True when both trees have the same entries, types, sizes and symlink targets. */
export async function treesMatch(a: string, b: string): Promise<boolean> {
	const [sa, sb] = await Promise.all([snapshot(a), snapshot(b)]);
	if (sa.size !== sb.size) return false;
	for (const [k, v] of sa) if (sb.get(k) !== v) return false;
	return true;
}

async function pathExists(p: string): Promise<boolean> {
	try {
		await fs.lstat(p);
		return true;
	} catch {
		return false;
	}
}

/**
 * Cross-device move: copy, verify the copy, and only then remove the source.
 * Never overwrites `dest`; a failed copy or verification keeps the source.
 */
export async function moveByCopy(src: string, dest: string): Promise<void> {
	if (await pathExists(dest)) throw new Error(`destination exists: ${dest}`);
	try {
		await fs.cp(src, dest, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
		if (!(await treesMatch(src, dest))) throw new Error(`copy verification failed for ${src}`);
	} catch (err) {
		await fs.rm(dest, { recursive: true, force: true });
		throw err;
	}
	await fs.rm(src, { recursive: true, force: true });
}

async function uniqueDest(base: string, name: string): Promise<string> {
	let candidate = path.join(base, name);
	for (let i = 1; await pathExists(candidate); i++) candidate = path.join(base, `${name}-${i}`);
	return candidate;
}

export interface RelocateResult {
	moved: { from: string; to: string }[];
	failed: { path: string; error: string }[];
}

type RenameFn = (from: string, to: string) => Promise<void>;

/**
 * Moves each backup dir under `destBase`, never overwriting. Keeps going after a
 * failure and reports it. Paths that resolve to the same directory move once.
 * `rename` is injectable so the EXDEV fallback can be exercised.
 */
export async function relocateSkillBackups(
	paths: string[],
	destBase: string,
	rename: RenameFn = fs.rename,
): Promise<RelocateResult> {
	await fs.mkdir(destBase, { recursive: true, mode: 0o700 });
	const result: RelocateResult = { moved: [], failed: [] };
	// Resolve every path up front: after the first move, aliases no longer resolve.
	const seen = new Set<string>();
	const unique: string[] = [];
	for (const src of paths) {
		try {
			const key = await fs.realpath(src);
			if (seen.has(key)) continue;
			seen.add(key);
		} catch {
			// vanished before we started: let the move attempt record the failure
		}
		unique.push(src);
	}
	for (const src of unique) {
		try {
			const dest = await uniqueDest(destBase, path.basename(src));
			try {
				await rename(src, dest);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
				await moveByCopy(src, dest);
			}
			result.moved.push({ from: src, to: dest });
		} catch (err) {
			result.failed.push({ path: src, error: err instanceof Error ? err.message : String(err) });
		}
	}
	return result;
}
