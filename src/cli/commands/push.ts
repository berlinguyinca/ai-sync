import type { Command } from "commander";
import pc from "picocolors";
import { getEnabledEnvironmentInstances } from "../../core/env-config.js";
import { gateFirstEnables } from "../../core/first-enable.js";
import { LockBusyError, withSyncLock } from "../../core/lock.js";
import type { SecretFinding } from "../../core/secret-scan.js";
import { settleConflicts } from "../../core/settle-conflicts.js";
import type { SyncPushResult } from "../../core/sync-engine.js";
import { syncPush } from "../../core/sync-engine.js";
import { getClaudeDir, getSyncRepoDir } from "../../platform/paths.js";
import { printFileChanges, printSkippedLinks } from "../format.js";
import { reportLockBusy } from "../lock-busy.js";

/**
 * Options for the push command handler.
 */
export interface PushOptions {
	repoPath?: string;
	claudeDir?: string;
	dryRun?: boolean;
	env?: string;
	verbose?: boolean;
	skipDiscovery?: boolean;
	/** How long to wait for the sync lock before giving up (default 30s). */
	lockTimeoutMs?: number;
}

/**
 * Core push logic extracted for testability.
 * Delegates to syncPush from the sync engine.
 */
export async function handlePush(options: PushOptions): Promise<SyncPushResult> {
	const enabled = getEnabledEnvironmentInstances();
	const syncRepoDir = options.repoPath ?? getSyncRepoDir();
	try {
		const result = await withSyncLock(
			syncRepoDir,
			async (): Promise<SyncPushResult> => {
				// Same first-enable gate as pull: never push an env that was not migrated or is blocked.
				const first = options.dryRun
					? {
							pullable: enabled,
							errors: {} as Record<string, string>,
							notes: [] as string[],
							unmerged: [] as string[],
						}
					: await gateFirstEnables(enabled, syncRepoDir, options.env, options.claudeDir);
				for (const note of first.notes) console.log(pc.yellow(note));
				if (first.unmerged.length > 0) {
					const files = first.unmerged.join(", ");
					return {
						filesUpdated: 0,
						pushed: false,
						message: "Nothing pushed: some files could not be merged with the repo.",
						fileChanges: [],
						errors: {
							...first.errors,
							conflicts: `${files}. The local version was kept; push again to publish it.`,
						},
					};
				}
				const blocked = Object.keys(first.errors).length > 0;
				if (
					blocked &&
					(first.pullable.length === 0 ||
						(options.env && !first.pullable.some((e) => e.id === options.env)))
				) {
					return {
						filesUpdated: 0,
						pushed: false,
						message: "Nothing pushed: blocked by first-enable migration.",
						fileChanges: [],
						errors: first.errors,
					};
				}
				const pushed = await syncPush({
					claudeDir: options.claudeDir ?? getClaudeDir(),
					syncRepoDir,
					environments: first.pullable,
					dryRun: options.dryRun,
					filterEnv: options.env,
					verbose: options.verbose,
					skipDiscovery: options.skipDiscovery,
				});
				if (!options.dryRun) {
					const claudeDir = options.claudeDir ?? getClaudeDir();
					await settleConflicts(syncRepoDir, claudeDir, first.pullable);
				}
				return blocked ? { ...pushed, errors: { ...first.errors, ...pushed.errors } } : pushed;
			},
			options.lockTimeoutMs === undefined ? {} : { timeoutMs: options.lockTimeoutMs },
		);
		if (result.errors) process.exitCode = 1;
		return result;
	} catch (error) {
		if (!(error instanceof LockBusyError)) throw error;
		reportLockBusy(error, "push");
		return {
			filesUpdated: 0,
			pushed: false,
			message: error.message,
			fileChanges: [],
			lockBusy: true,
		};
	}
}

/**
 * Prints per-environment error summary if any errors occurred.
 * Secret findings are printed separately as `path:line ruleId` (never values).
 */
function printErrors(errors: Record<string, string>): void {
	for (const [envId, message] of Object.entries(errors)) {
		if (envId === "secrets") continue;
		console.error(pc.red(`  ${envId}: ${message}`));
	}
}

/** Prints blocked-push findings, one `path:line ruleId` per line. */
export function printSecretFindings(findings: readonly SecretFinding[]): void {
	console.error(pc.red(`Push blocked: ${findings.length} secret finding(s). Nothing was pushed.`));
	for (const f of findings) console.error(pc.red(`  ${f.path}:${f.line} ${f.ruleId}`));
	console.error(
		pc.red(
			'  Remove the secret, or mark a deliberate false positive with "ai-sync:allow-secret <ruleId>" on that line.',
		),
	);
}

/**
 * Registers the "push" subcommand on the CLI program.
 */
export function registerPushCommand(program: Command): void {
	program
		.command("push")
		.description("Push local config changes to the remote repo")
		.option("--repo-path <path>", "Custom sync repo path", getSyncRepoDir())
		.option("--claude-dir <path>", "Custom ~/.claude path", getClaudeDir())
		.option("-v, --verbose", "Show detailed file changes", false)
		.option("-n, --dry-run", "Show what would be pushed without making changes", false)
		.option(
			"--env <id>",
			"Only push a specific environment (claude, codex, opencode, antigravity or pi)",
		)
		.option("--skip-discovery", "Skip tool discovery", false)
		.action(
			async (opts: {
				repoPath?: string;
				claudeDir?: string;
				verbose: boolean;
				dryRun: boolean;
				env?: string;
				skipDiscovery: boolean;
			}) => {
				try {
					const result = await handlePush(opts);
					if (result.lockBusy) return;
					const otherErrors = Object.keys(result.errors ?? {}).some((k) => k !== "secrets");
					if (result.errors && otherErrors) {
						console.error(pc.red("Errors during push:"));
						printErrors(result.errors);
					}
					printSkippedLinks(result.skippedLinks);
					if (result.secretFindings) {
						printSecretFindings(result.secretFindings);
						return;
					}
					if (result.dryRun) {
						if (opts.verbose && result.fileChanges.length > 0) {
							printFileChanges(result.fileChanges);
						}
						console.log(pc.cyan(result.message));
					} else if (result.pushed) {
						if (result.secretScanSkipped) {
							console.warn(
								pc.yellow(
									`Warning: not scanned for secrets (binary, over 1 MiB or unreadable): ${result.secretScanSkipped.join(", ")}`,
								),
							);
						}
						if (opts.verbose && result.fileChanges.length > 0) {
							printFileChanges(result.fileChanges);
						}
						console.log(pc.green(result.message));
					} else if (otherErrors) {
						console.error(pc.red("Nothing pushed (see above)."));
					} else {
						console.log(pc.yellow("No changes to push -- already up to date"));
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					console.error(pc.red(`Push failed: ${message}`));
					process.exitCode = 1;
				}
			},
		);
}
