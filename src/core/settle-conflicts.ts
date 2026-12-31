import { type Environment, getEnvironmentById } from "./environment.js";
import { readHeld, writeHeld } from "./held-conflicts.js";
import type { SecretFinding } from "./secret-scan.js";
import { syncPush } from "./sync-engine.js";

/** What keeps the daemon from publishing: files still in conflict, or secrets found on the way. */
export interface Unsettled {
	files: string[];
	secretFindings?: SecretFinding[];
}

/**
 * Held paths (see held-conflicts.ts) whose local version still differs from the repo's. A path is
 * settled once they match: the user pushed their version or took the repo's. Settled paths are
 * forgotten; those of environments left out of this run are kept but not reported.
 */
export async function unsettledConflicts(
	repoDir: string,
	claudeDir: string,
	environments: Environment[],
): Promise<Unsettled> {
	const held = await readHeld(repoDir);
	if (held.length === 0) return { files: [] };
	const leftOut = (p: string): boolean => {
		const env = getEnvironmentById(p.split("/")[0] ?? "");
		return env !== undefined && !environments.some((e) => e.id === env.id);
	};
	const inScope = held.filter((p) => !leftOut(p));
	if (inScope.length === 0) return { files: [] };
	const preview = await syncPush({
		claudeDir,
		syncRepoDir: repoDir,
		environments,
		skipDiscovery: true,
		dryRun: true,
	});
	// Without a complete preview nothing can be called settled.
	if (preview.errors) return { files: inScope, secretFindings: preview.secretFindings };
	const files = inScope.filter((p) =>
		preview.fileChanges.some((c) => c.path === p || c.path.startsWith(`${p}/`)),
	);
	if (files.length < inScope.length) {
		await writeHeld(repoDir, [...held.filter(leftOut), ...files]);
	}
	return { files };
}

/**
 * Forgets what a manual push or forced pull just settled, so that a later edit of the same file is
 * an ordinary change. Never fails the command: a path left behind is checked again by the daemon.
 */
export async function settleConflicts(
	repoDir: string,
	claudeDir: string,
	environments: Environment[],
): Promise<void> {
	try {
		await unsettledConflicts(repoDir, claudeDir, environments);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		console.warn(`Could not update the list of files in conflict: ${detail}`);
	}
}
