import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ensureStateDir, getStateDir } from "../platform/paths.js";
import { type Environment, getEnvironmentById } from "./environment.js";
import { detectRepoVersion } from "./migration.js";

/**
 * Files a pull could not bring in line with the repo (changed on both sides, an AI merge awaiting
 * review, or an error), per sync repo. A pull moves the clone past the remote's change, so later
 * runs only see a local edit; without this record the daemon would publish over that change.
 */
type HeldConflicts = Record<string, string[]>;

const FILE = "held-conflicts.json";

async function readAll(stateDir: string = getStateDir()): Promise<HeldConflicts> {
	let text: string;
	try {
		text = await fs.readFile(path.join(stateDir, FILE), "utf-8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw err;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`${path.join(stateDir, FILE)} is not a JSON object`);
	}
	return Object.fromEntries(
		Object.entries(parsed).map(([repo, paths]) => [
			repo,
			Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string") : [],
		]),
	);
}

/**
 * Held paths of one sync repo in its current layout: a v1 path recorded before a migration to v2
 * is returned under `claude/`. The sync engine handles every other version as flat. Unreadable
 * state throws: it must not count as "none".
 */
export async function readHeld(syncRepoDir: string, stateDir?: string): Promise<string[]> {
	const all = await readAll(stateDir);
	if (Object.keys(all).length === 0) return [];
	const held = all[await fs.realpath(syncRepoDir)] ?? [];
	if (held.length === 0 || (await detectRepoVersion(syncRepoDir)) !== 2) return held;
	return held.map((p) => (getEnvironmentById(p.split("/")[0] ?? "") ? p : `claude/${p}`));
}

/** True unless the held path belongs to a known environment that is not in `environments`. */
export function isHeldFor(held: string, environments: Environment[]): boolean {
	const env = getEnvironmentById(held.split("/")[0] ?? "");
	return env === undefined || environments.some((e) => e.id === env.id);
}

/** Replaces the held paths of one sync repo. Call under the sync lock. */
export async function writeHeld(syncRepoDir: string, paths: string[]): Promise<void> {
	const { [await fs.realpath(syncRepoDir)]: _old, ...others } = await readAll();
	const sorted = [...new Set(paths)].sort();
	const next = sorted.length > 0 ? { ...others, [await fs.realpath(syncRepoDir)]: sorted } : others;
	const file = path.join(ensureStateDir(), FILE);
	const tmp = `${file}.${process.pid}.tmp`;
	await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
	await fs.rename(tmp, file);
}

export async function addHeld(syncRepoDir: string, paths: string[]): Promise<void> {
	if (paths.length > 0) await writeHeld(syncRepoDir, [...(await readHeld(syncRepoDir)), ...paths]);
}
