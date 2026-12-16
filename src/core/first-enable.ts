import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fetchRemote, getStatus } from "../git/repo.js";
import { ensureStateDir } from "../platform/paths.js";
import { makeAllowlistFn } from "./env-helpers.js";
import type { Environment } from "./environment.js";
import { detectRepoVersion } from "./migration.js";
import { scanDirectory } from "./scanner.js";
import { type SecretFinding, scanForSecrets } from "./secret-scan.js";
import { loadSyncConfig } from "./sync-config.js";
import { readLocalFile, syncPush } from "./sync-engine.js";

const FIRST_ENABLE_FILE = "first-enable.json";

/** Outcome of {@link firstEnable}. Findings never carry secret values. */
export type FirstEnableResult =
	| { kind: "already-enabled"; pushed: 0 }
	| { kind: "pushed"; pushed: number; scanSkipped: string[] }
	/** Scan is clean but the remote is ahead, so nothing was pushed; retried on the next run. */
	| { kind: "deferred"; pushed: 0; reason: string }
	| { kind: "blocked"; findings: SecretFinding[] };

export interface FirstEnableContext {
	syncRepoDir: string;
	/** Overrides the state file location (defaults to the machine-local state dir). */
	stateFile?: string;
}

function stateFilePath(ctx: FirstEnableContext): string {
	return ctx.stateFile ?? path.join(ensureStateDir(), FIRST_ENABLE_FILE);
}

/** Environment ids already migrated on this machine. Unreadable or malformed state counts as none. */
export async function readFirstEnabled(ctx: FirstEnableContext): Promise<string[]> {
	try {
		const parsed: unknown = JSON.parse(await fs.readFile(stateFilePath(ctx), "utf-8"));
		const list = (parsed as { enabled?: unknown } | null)?.enabled;
		if (Array.isArray(list)) return list.filter((e): e is string => typeof e === "string");
	} catch {
		// No file or malformed: nothing recorded yet
	}
	return [];
}

async function recordFirstEnabled(id: string, ctx: FirstEnableContext): Promise<void> {
	const enabled = await readFirstEnabled(ctx);
	if (enabled.includes(id)) return;
	const file = stateFilePath(ctx);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, `${JSON.stringify({ enabled: [...enabled, id] }, null, 2)}\n`, {
		mode: 0o600,
	});
}

/** Scans the env's mirrored local files; the config dir may not exist yet. */
async function scanLocalMirror(
	env: Environment,
	ctx: FirstEnableContext,
): Promise<SecretFinding[]> {
	const configDir = env.getConfigDir();
	const syncConfig = await loadSyncConfig(ctx.syncRepoDir);
	let relPaths: string[];
	try {
		relPaths = await scanDirectory(configDir, makeAllowlistFn(env, syncConfig));
	} catch (err) {
		// Only an absent config dir (harness not installed) means "nothing to scan".
		if (
			!(await fs.access(configDir).then(
				() => true,
				() => false,
			))
		)
			return [];
		throw err;
	}
	const files: { path: string; content: string }[] = [];
	for (const rel of relPaths) {
		const content = await readLocalFile(path.join(configDir, rel));
		if (content !== null) files.push({ path: `${env.id}/${rel}`, content });
	}
	return (await scanForSecrets(files)).findings;
}

/**
 * First enable of an environment on this machine: scan its mirrored local
 * files, then push them before any pull can touch them. A secret finding
 * blocks everything (nothing is staged, committed or pushed) and the env is
 * not recorded, so the next run re-scans. State: `first-enable.json`.
 */
export async function firstEnable(
	env: Environment,
	ctx: FirstEnableContext,
): Promise<FirstEnableResult> {
	if ((await readFirstEnabled(ctx)).includes(env.id)) return { kind: "already-enabled", pushed: 0 };

	const findings = await scanLocalMirror(env, ctx);
	if (findings.length > 0) return { kind: "blocked", findings };

	// Only v2 repos mirror per-environment subdirectories; older layouts sync claude alone.
	if ((await detectRepoVersion(ctx.syncRepoDir)) !== 2) {
		return { kind: "deferred", pushed: 0, reason: "sync repo is not a v2 multi-environment repo" };
	}

	await fetchRemote(ctx.syncRepoDir);
	const { behind } = await getStatus(ctx.syncRepoDir);
	if (behind > 0) {
		return {
			kind: "deferred",
			pushed: 0,
			reason: `remote is ${behind} commit(s) ahead; ${env.id} is pushed on the next push after a pull`,
		};
	}

	const result = await syncPush({
		syncRepoDir: ctx.syncRepoDir,
		environments: [env],
		filterEnv: env.id,
		skipDiscovery: true,
	});
	if (result.secretFindings) return { kind: "blocked", findings: result.secretFindings };
	const failure = Object.entries(result.errors ?? {}).find(([k]) => k !== "secrets");
	if (failure) throw new Error(`first enable of ${env.id} failed: ${failure[1]}`);
	await recordFirstEnabled(env.id, ctx);
	return {
		kind: "pushed",
		pushed: result.filesUpdated,
		scanSkipped: result.secretScanSkipped ?? [],
	};
}
