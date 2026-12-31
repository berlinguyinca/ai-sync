import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fetchRemote, getStatus } from "../git/repo.js";
import { ensureStateDir, getClaudeDir } from "../platform/paths.js";
import { makeAllowlistFn } from "./env-helpers.js";
import type { Environment } from "./environment.js";
import { detectRepoVersion } from "./migration.js";
import { scanDirectory } from "./scanner.js";
import { type SecretFinding, scanForSecrets } from "./secret-scan.js";
import { loadSyncConfig } from "./sync-config.js";
import { readLocalFile, type SyncPullResult, syncPull, syncPush } from "./sync-engine.js";

const FIRST_ENABLE_FILE = "first-enable.json";

/** Outcome of {@link firstEnable}. Findings never carry secret values. */
export type FirstEnableResult =
	| { kind: "already-enabled"; pushed: 0 }
	| { kind: "pushed"; pushed: number; scanSkipped: string[] }
	/** The repo already held this env's content: it was pulled, nothing was pushed. */
	| { kind: "pulled-first"; pushed: 0; pull: SyncPullResult }
	/** Scan is clean but the remote is ahead, so nothing was pushed; retried on the next run. */
	| { kind: "deferred"; pushed: 0; reason: string }
	| { kind: "blocked"; findings: SecretFinding[] };

export interface FirstEnableContext {
	syncRepoDir: string;
	/** Overrides the state file location (defaults to the machine-local state dir). */
	stateFile?: string;
	/** Claude directory the first-enable pull writes into (defaults to `getClaudeDir()`). */
	claudeDir?: string;
}

function stateFilePath(ctx: FirstEnableContext): string {
	return ctx.stateFile ?? path.join(ensureStateDir(), FIRST_ENABLE_FILE);
}

interface FirstEnableState {
	/** Migrated and enabled. */
	enabled: string[];
	/** Migrated earlier, then disabled. */
	disabled: string[];
}

/** Unreadable or malformed state counts as empty. */
async function readState(ctx: FirstEnableContext): Promise<FirstEnableState> {
	let parsed: { enabled?: unknown; disabled?: unknown } | null = null;
	try {
		parsed = JSON.parse(await fs.readFile(stateFilePath(ctx), "utf-8"));
	} catch {
		// No file or malformed: nothing recorded yet
	}
	const ids = (list: unknown): string[] =>
		Array.isArray(list) ? list.filter((e): e is string => typeof e === "string") : [];
	return { enabled: ids(parsed?.enabled), disabled: ids(parsed?.disabled) };
}

/** Environment ids already migrated on this machine. */
export async function readFirstEnabled(ctx: FirstEnableContext): Promise<string[]> {
	return (await readState(ctx)).enabled;
}

async function recordFirstEnabled(id: string, ctx: FirstEnableContext): Promise<void> {
	const { enabled, disabled } = await readState(ctx);
	if (enabled.includes(id)) return;
	await writeState(
		{ enabled: [...enabled, id], disabled: disabled.filter((other) => other !== id) },
		ctx,
	);
}

/**
 * Marks recorded environments that are no longer enabled as disabled. They miss what other
 * machines publish from now on, so enabling one again must first catch up (see `firstEnable`).
 */
async function recordDisabled(enabledIds: string[], ctx: FirstEnableContext): Promise<void> {
	const { enabled, disabled } = await readState(ctx);
	const dropped = enabled.filter((id) => !enabledIds.includes(id));
	if (dropped.length === 0) return;
	await writeState(
		{
			enabled: enabled.filter((id) => !dropped.includes(id)),
			disabled: [...new Set([...disabled, ...dropped])],
		},
		ctx,
	);
}

async function writeState(state: FirstEnableState, ctx: FirstEnableContext): Promise<void> {
	const file = stateFilePath(ctx);
	await fs.mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}`;
	const { enabled, disabled } = state;
	const contents = disabled.length > 0 ? { enabled, disabled } : { enabled };
	try {
		await fs.writeFile(tmp, `${JSON.stringify(contents, null, 2)}\n`, { mode: 0o600 });
		await fs.rename(tmp, file);
	} catch (err) {
		await fs.rm(tmp, { force: true });
		throw err;
	}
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

/** True when the sync repo already tracks syncable files for this env. */
async function repoHoldsContent(env: Environment, ctx: FirstEnableContext): Promise<boolean> {
	const dir = path.join(ctx.syncRepoDir, env.id);
	const exists = await fs.access(dir).then(
		() => true,
		() => false,
	);
	if (!exists) return false;
	const syncConfig = await loadSyncConfig(ctx.syncRepoDir);
	return (await scanDirectory(dir, makeAllowlistFn(env, syncConfig))).length > 0;
}

/**
 * First enable of an environment on this machine. If the sync repo already holds its files,
 * they are pulled and nothing is pushed, so local secrets are no reason to stop (every push
 * scans on its own). Otherwise: scan the mirrored local files, then push them before any pull
 * can touch them.
 *
 * An environment that was enabled here before and then disabled takes the repo's version of
 * every file the repo has (local versions go into the pull's backup). Its local files may just be
 * old, and pushing them would revert what other machines published in the meantime.
 *
 * A secret finding
 * blocks everything (nothing is staged, committed or pushed) and the env is
 * not recorded, so the next run re-scans. State: `first-enable.json`.
 */
export async function firstEnable(
	env: Environment,
	ctx: FirstEnableContext,
): Promise<FirstEnableResult> {
	const state = await readState(ctx);
	if (state.enabled.includes(env.id)) return { kind: "already-enabled", pushed: 0 };

	// Only v2 repos mirror per-environment subdirectories; older layouts sync claude alone.
	const isV2 = (await detectRepoVersion(ctx.syncRepoDir)) === 2;
	const reEnabled = isV2 && state.disabled.includes(env.id);
	if (isV2 && !reEnabled) {
		// Checked before the scan: a stale clone may lack content the remote already has, and
		// deferring only leads to a pull.
		await fetchRemote(ctx.syncRepoDir);
		const { behind } = await getStatus(ctx.syncRepoDir);
		if (behind > 0) {
			return {
				kind: "deferred",
				pushed: 0,
				reason: `remote is ${behind} commit(s) ahead; ${env.id} is pushed on the next push after a pull`,
			};
		}
	}
	const pullOnly = reEnabled || (isV2 && (await repoHoldsContent(env, ctx)));
	if (!pullOnly) {
		const findings = await scanLocalMirror(env, ctx);
		if (findings.length > 0) return { kind: "blocked", findings };
	}
	if (!isV2) {
		return { kind: "deferred", pushed: 0, reason: "sync repo is not a v2 multi-environment repo" };
	}

	// Content other machines already published must be pulled before anything is pushed:
	// syncPush prunes repo files that are missing locally. Pull it now, then record the env.
	if (pullOnly) {
		const pull = await syncPull({
			claudeDir: ctx.claudeDir ?? getClaudeDir(),
			syncRepoDir: ctx.syncRepoDir,
			environments: [env],
			filterEnv: env.id,
			noProvision: true,
			force: reEnabled,
		});
		if (pull.conflict || pull.conflicts?.length || pull.errors) {
			throw new Error(
				`first enable of ${env.id}: pulling existing content did not complete cleanly`,
			);
		}
		await recordFirstEnabled(env.id, ctx);
		return { kind: "pulled-first", pushed: 0, pull };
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

/** Result of {@link gateFirstEnables}. */
export interface FirstEnableGate {
	/** Environments that may be pulled into or pushed this run. */
	pullable: Environment[];
	/** `first-enable:<id>` to message; messages never carry secret values. */
	errors: Record<string, string>;
	/** Findings of blocked environments (`path:line ruleId`, no values). */
	findings: SecretFinding[];
	/** Informational lines: first pushes made and files the scanner skipped. */
	notes: string[];
	/** Results of first-enable pulls, oldest first. */
	pulls: SyncPullResult[];
}

/**
 * `environments` must be all enabled environments, also when `filterEnv` narrows the run.
 * Migrates not-yet-recorded environments (scan, then push) before a pull can touch them.
 * An environment that is blocked by a secret finding or fails to migrate is left out of
 * the run and reported in `errors`. Shared by `pull` and the daemon tick so neither can
 * pull into, or push from, an unmigrated or blocked environment.
 */
export async function gateFirstEnables(
	environments: Environment[],
	syncRepoDir: string,
	filterEnv?: string,
	claudeDir?: string,
): Promise<FirstEnableGate> {
	const gate: FirstEnableGate = {
		pullable: [],
		errors: {},
		findings: [],
		notes: [],
		pulls: [],
	};
	await recordDisabled(
		environments.map((env) => env.id),
		{ syncRepoDir },
	);
	for (const env of environments) {
		if (filterEnv !== undefined && env.id !== filterEnv) {
			gate.pullable.push(env);
			continue;
		}
		try {
			const outcome = await firstEnable(env, { syncRepoDir, claudeDir });
			if (outcome.kind === "blocked") {
				const list = outcome.findings.map((f) => `${f.path}:${f.line} ${f.ruleId}`).join(", ");
				gate.errors[`first-enable:${env.id}`] =
					`blocked by ${outcome.findings.length} secret finding(s): ${list}. Nothing was pushed and ${env.id} was not pulled.`;
				gate.findings.push(...outcome.findings);
				continue;
			}
			if (outcome.kind === "pulled-first") {
				const backup = outcome.pull.backupDir === "" ? "" : `; backup at ${outcome.pull.backupDir}`;
				gate.notes.push(
					`first enable of ${env.id}: pulled existing repo content (nothing pushed)${backup}`,
				);
				gate.pulls.push(outcome.pull);
			}
			if (outcome.kind === "pushed") {
				gate.notes.push(`first enable of ${env.id}: pushed ${outcome.pushed} file(s)`);
				for (const f of outcome.scanSkipped) {
					gate.notes.push(`first enable of ${env.id}: ${f} was not secret-scanned (skipped)`);
				}
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			gate.errors[`first-enable:${env.id}`] = `${message}. ${env.id} was not pulled.`;
			continue;
		}
		gate.pullable.push(env);
	}
	return gate;
}
