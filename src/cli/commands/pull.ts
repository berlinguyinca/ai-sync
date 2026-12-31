import type { Command } from "commander";
import pc from "picocolors";
import { getEnabledEnvironmentInstances } from "../../core/env-config.js";
import type { Environment } from "../../core/environment.js";
import { gateFirstEnables } from "../../core/first-enable.js";
import { LockBusyError, withSyncLock } from "../../core/lock.js";
import { enforcePiGateway, type PiGatewayReport } from "../../core/pi-gateway-policy.js";
import { settleConflicts } from "../../core/settle-conflicts.js";
import { loadSyncConfig, type SyncConfig } from "../../core/sync-config.js";
import type { SyncPullResult } from "../../core/sync-engine.js";
import { syncPull } from "../../core/sync-engine.js";
import { getClaudeDir, getSyncRepoDir } from "../../platform/paths.js";
import { printFileChanges, printSkippedLinks } from "../format.js";
import { reportLockBusy } from "../lock-busy.js";
import { printVerifyResult, verifyEnvironments } from "./verify.js";

/**
 * Options for the pull command handler.
 */
export interface PullOptions {
	repoPath?: string;
	claudeDir?: string;
	dryRun?: boolean;
	env?: string;
	verbose?: boolean;
	force?: boolean;
	noProvision?: boolean;
	/** How long to wait for the sync lock before giving up (default 30s). */
	lockTimeoutMs?: number;
}

/**
 * Applies the Pi gateway-only policy after a pull. Honours `--env`: pulling one
 * environment never touches another's files.
 */
export async function pullPiGatewayReports(
	environments: readonly Environment[],
	syncConfig: SyncConfig,
	envId?: string,
	lockTimeoutMs?: number,
): Promise<PiGatewayReport[]> {
	// Under the sync lock: a repair rewrites models.json and must not race a concurrent pull.
	try {
		return await withSyncLock(
			getSyncRepoDir(),
			() =>
				enforcePiGateway(envId ? environments.filter((e) => e.id === envId) : environments, {
					hosts: syncConfig.piGatewayHosts,
					repair: syncConfig.piGatewayRepair,
				}),
			lockTimeoutMs === undefined ? {} : { timeoutMs: lockTimeoutMs },
		);
	} catch (error) {
		if (!(error instanceof LockBusyError)) throw error;
		return [
			{
				level: "warn",
				message:
					"pi models.json: sync lock busy; gateway policy not enforced this run (run `ai-sync verify`)",
			},
		];
	}
}

/** Adds what first-enable pulls already applied, backed up or could not merge to the last result. */
function withFirstPulls(firstPulls: SyncPullResult[], last: SyncPullResult): SyncPullResult {
	const runs = [...firstPulls, last];
	const conflicts = runs.flatMap((r) => r.conflicts ?? []);
	const staged = runs.flatMap((r) => r.staged ?? []);
	return {
		...last,
		backupDir: last.backupDir || (runs.find((r) => r.backupDir !== "")?.backupDir ?? ""),
		fileChanges: runs.flatMap((r) => r.fileChanges),
		...(conflicts.length > 0 && { conflicts }),
		...(staged.length > 0 && { staged }),
	};
}

/**
 * Core pull logic extracted for testability.
 * Delegates to syncPull from the sync engine.
 */
export async function handlePull(options: PullOptions): Promise<SyncPullResult> {
	const enabled = getEnabledEnvironmentInstances();
	const syncRepoDir = options.repoPath ?? getSyncRepoDir();
	try {
		return await withSyncLock(
			syncRepoDir,
			async () => {
				const first = options.dryRun
					? {
							pullable: enabled,
							errors: {} as Record<string, string>,
							notes: [] as string[],
							pulls: [] as SyncPullResult[],
						}
					: await gateFirstEnables(
							enabled,
							syncRepoDir,
							options.env,
							options.claudeDir,
							options.force,
						);
				const blocked = Object.keys(first.errors).length > 0;
				for (const note of first.notes) console.log(pc.yellow(note));
				if (blocked) process.exitCode = 1;
				if (options.env && !enabled.some((e) => e.id === options.env)) {
					process.exitCode = 1;
					return {
						backupDir: "",
						filesApplied: 0,
						message: `Nothing pulled: environment "${options.env}" is not enabled.`,
						fileChanges: [],
					};
				}
				if (
					first.pullable.length === 0 ||
					(options.env && !first.pullable.some((e) => e.id === options.env))
				) {
					// Never hand syncPull an empty list: it would fall back to the legacy claude path.
					const nothing: SyncPullResult = {
						backupDir: "",
						filesApplied: 0,
						message: "Nothing pulled: every environment is blocked by first-enable migration.",
						fileChanges: [],
						errors: first.errors,
					};
					return withFirstPulls(first.pulls, nothing);
				}
				const pulled = await syncPull({
					claudeDir: options.claudeDir ?? getClaudeDir(),
					syncRepoDir,
					environments: first.pullable,
					dryRun: options.dryRun,
					filterEnv: options.env,
					verbose: options.verbose,
					force: options.force,
					noProvision: options.noProvision,
				});
				if (options.force && !options.dryRun) {
					const claudeDir = options.claudeDir ?? getClaudeDir();
					await settleConflicts(syncRepoDir, claudeDir, first.pullable);
				}
				const result = withFirstPulls(first.pulls, pulled);
				return blocked ? { ...result, errors: { ...first.errors, ...result.errors } } : result;
			},
			options.lockTimeoutMs === undefined ? {} : { timeoutMs: options.lockTimeoutMs },
		);
	} catch (error) {
		if (!(error instanceof LockBusyError)) throw error;
		reportLockBusy(error, "pull");
		return {
			backupDir: "",
			filesApplied: 0,
			message: error.message,
			fileChanges: [],
			lockBusy: true,
		};
	}
}

/**
 * Registers the "pull" subcommand on the CLI program.
 */
export function registerPullCommand(program: Command): void {
	program
		.command("pull")
		.description("Pull remote changes to local config directories")
		.option("--repo-path <path>", "Custom sync repo path", getSyncRepoDir())
		.option("--claude-dir <path>", "Custom ~/.claude path", getClaudeDir())
		.option("-v, --verbose", "Show detailed file changes", false)
		.option("-n, --dry-run", "Show what would be pulled without making changes", false)
		.option("-f, --force", "Overwrite locally modified files instead of preserving them", false)
		.option(
			"--env <id>",
			"Only pull a specific environment (claude, codex, opencode, antigravity or pi)",
		)
		.option("--no-provision", "Skip tool provisioning")
		.action(
			async (opts: {
				repoPath?: string;
				claudeDir?: string;
				verbose: boolean;
				dryRun: boolean;
				force: boolean;
				env?: string;
				provision: boolean;
			}) => {
				try {
					const result = await handlePull({ ...opts, noProvision: !opts.provision });
					if (result.lockBusy) return;
					if (result.conflict) {
						console.error(
							pc.red(
								`Pull stopped: ${result.conflict.files.length} file(s) conflict with the remote. Nothing was applied locally.`,
							),
						);
						for (const file of result.conflict.files) console.error(pc.red(`  ${file}`));
						console.error(
							pc.red(
								"Resolve the conflict in the sync repo (or push your changes), then pull again.",
							),
						);
						process.exitCode = 1;
						return;
					}
					if (result.errors) {
						for (const [envId, message] of Object.entries(result.errors)) {
							console.error(pc.red(`  ${envId}: ${message}`));
						}
					}
					printSkippedLinks(result.skippedLinks);
					if (opts.verbose && result.fileChanges.length > 0) {
						printFileChanges(result.fileChanges);
					}
					if (result.dryRun) {
						console.log(pc.cyan(result.message));
					} else if (result.errors && Object.keys(result.errors).length > 0) {
						const failed = Object.keys(result.errors).map((id) => id.replace(/^first-enable:/, ""));
						console.error(
							pc.red(
								`Pull incomplete, not synced: ${failed.join(", ")} (see above). ${result.fileChanges.length} other changed file(s) pulled.`,
							),
						);
						process.exitCode = 1;
					} else if (result.fileChanges.length > 0) {
						console.log(pc.green(`Pulled ${result.fileChanges.length} changed files from remote`));
					} else {
						console.log(pc.green("Pulled from remote -- already up to date"));
					}
					if (result.conflicts && result.conflicts.length > 0) {
						console.log(
							pc.yellow(
								`\n${result.conflicts.length} file(s) had local changes — kept local versions:`,
							),
						);
						for (const c of result.conflicts) {
							const label = c.type === "deleted" ? "(remote deleted)" : "(both modified)";
							console.log(pc.yellow(`  ${c.path} ${label}`));
						}
						console.log(
							pc.yellow(
								"\nRun 'ai-sync push' to publish your local changes, or 'ai-sync pull --force' to overwrite.",
							),
						);
					}
					if (result.provisioning) {
						const p = result.provisioning;
						if (p.commands.length > 0) {
							console.log(pc.cyan("\nTool provisioning (autoInstall: off):"));
							for (const cmd of p.commands) {
								console.log(pc.cyan(`  ${cmd}`));
							}
						}
						if (p.installed.length > 0) {
							console.log(pc.green(`\nProvisioned ${p.installed.length} tool(s)`));
						}
						if (p.failed.length > 0) {
							console.log(pc.red(`\n${p.failed.length} tool(s) failed to install`));
						}
						if (p.skipped.length > 0 && opts.verbose) {
							console.log(pc.dim(`${p.skipped.length} tool(s) already installed`));
						}
					}
					if (!result.dryRun && result.backupDir) {
						console.log(pc.dim(`Backup saved to: ${result.backupDir}`));
					}
					if (!result.dryRun) {
						const syncConfig = await loadSyncConfig(opts.repoPath ?? getSyncRepoDir());
						const envs = getEnabledEnvironmentInstances();
						for (const report of await pullPiGatewayReports(envs, syncConfig, opts.env)) {
							const color = report.level === "error" ? pc.red : pc.yellow;
							console.log(color(`\n${report.message}`));
							if (report.level === "error") process.exitCode = 1;
						}
						if (syncConfig.verify) {
							const results = await verifyEnvironments(envs, opts.env, {
								piGatewayHosts: syncConfig.piGatewayHosts,
							});
							console.log(pc.cyan("\nVerifying pulled configuration (verify: true):"));
							for (const r of results) printVerifyResult(r);
							if (results.some((r) => !r.ok)) {
								console.error(
									pc.red(
										`Verification failed. Nothing was rolled back.${
											result.backupDir
												? ` Restore the pre-pull files from the backup at ${result.backupDir} if needed.`
												: " This pull took no backup: it changed no local files, or there were none to back up."
										}`,
									),
								);
								process.exitCode = 1;
							}
						}
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					console.error(pc.red(`Pull failed: ${message}`));
					process.exitCode = 1;
				}
			},
		);
}
