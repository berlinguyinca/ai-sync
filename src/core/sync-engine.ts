import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import pc from "picocolors";
import { gitClient } from "../git/client.js";
import {
	addFiles,
	commitFiles,
	fetchAndRebase,
	fetchRemote,
	getStatus,
	hasRemote,
	pushToRemote,
	readTreeAt,
} from "../git/repo.js";
import { makeAllowlistFn, makeDefaultAllowlistFn, needsPathRewrite } from "./env-helpers.js";
import type { Environment } from "./environment.js";
import { errCode, SyncError } from "./errors.js";
import { addHeld, readHeld } from "./held-conflicts.js";
import { isPathIgnored } from "./manifest.js";
import { createAdapter } from "./merge/adapters/index.js";
import { defaultMergeConfig, loadMergeConfig, type MergeConfig } from "./merge/config.js";
import { tryAiMerge } from "./merge/index.js";
import type { MergeResolver } from "./merge/resolver.js";
import type { StagedEntry } from "./merge/staging.js";
import { detectRepoVersion, migrateToV3 } from "./migration.js";
import { expandPathsForLocal, PathRewriteError, rewritePathsForRepo } from "./path-rewriter.js";
import type { ProvisionResult } from "./provisioner.js";
import { discoverTools, preflightCheck, provision, writeManifest } from "./provisioner.js";
import { assertBackupPossible, PullBackup, PullBackupError } from "./pull-backup.js";
import { type AllowlistFn, scanDirectory } from "./scanner.js";
import { type SecretFinding, scanForSecrets } from "./secret-scan.js";
import { loadSyncConfig, type SyncConfig } from "./sync-config.js";
import {
	advanceJournal,
	beginJournal,
	clearJournal,
	recoverIfInterrupted,
} from "./sync-journal.js";
import { ToolManifestSchema } from "./tool-manifest.js";

/**
 * Options for sync operations.
 */
export interface SyncOptions {
	/** @deprecated Use environments instead. Falls back to single claude env. */
	claudeDir?: string;
	syncRepoDir: string;
	homeDir?: string;
	environments?: Environment[];
	/** When true, compute changes without writing files or pushing/pulling. */
	dryRun?: boolean;
	/** Limit operation to a specific environment by id. */
	filterEnv?: string;
	/** When true, emit progress messages to stdout during operations. */
	verbose?: boolean;
	/** Force overwrite of locally modified files during pull. */
	force?: boolean;
	/**
	 * Environments that were disabled for a while, with the commit they were last synced at.
	 * That commit is their merge base, and the repo's version wins over local changes.
	 */
	catchUp?: ReadonlyMap<string, string>;
	/** Skip tool discovery during push. */
	skipDiscovery?: boolean;
	/** Skip tool provisioning during pull. */
	noProvision?: boolean;
}

/**
 * Logs a message to stdout when verbose mode is enabled.
 */
function verboseLog(options: SyncOptions, message: string): void {
	if (options.verbose) {
		console.log(pc.dim(`  [verbose] ${message}`));
	}
}

/**
 * Writes file content and preserves the source file's permission mode.
 *
 * Plugin hooks and scripts require executable bits (e.g., 0o755).
 * Plain fs.writeFile creates files with default 0o644, which breaks
 * executable scripts after sync. This copies the mode from srcPath
 * so that git records it correctly (push) and local files remain
 * executable (pull).
 */
async function writeFilePreservingMode(
	srcPath: string,
	destPath: string,
	content: string,
): Promise<void> {
	const stat = await fs.stat(srcPath);
	await fs.writeFile(destPath, content);
	await fs.chmod(destPath, stat.mode);
}

export { SyncError };

/**
 * True if `target` exists. Absence (ENOENT/ENOTDIR) is a normal answer; any other
 * failure (EACCES, EIO, ...) means we cannot tell, so it throws SyncError.
 */
async function pathExists(
	target: string,
	what: string,
	mode: number = fsConstants.F_OK,
	op = "push",
): Promise<boolean> {
	try {
		await fs.access(target, mode);
		return true;
	} catch (err) {
		if (isNotFound(err)) return false;
		throw new SyncError(`${op}: cannot access ${what} ${target} (${errCode(err)})`, {
			cause: err,
		});
	}
}

/**
 * Reads a local file for push. Returns null when the file vanished between scan and read
 * (absent is fine: it was deleted concurrently, so there is nothing to push). Any other
 * failure throws SyncError naming the path (never contents).
 */
export async function readLocalFile(srcPath: string): Promise<string | null> {
	try {
		return await fs.readFile(srcPath, "utf-8");
	} catch (err) {
		if (isNotFound(err)) return null;
		throw new SyncError(`push: cannot read ${srcPath} (${errCode(err)})`, { cause: err });
	}
}

/**
 * Reads a file during pull/status. Absent (ENOENT/ENOTDIR) is a normal answer and returns
 * null; any other failure throws SyncError naming the path (never contents).
 */
async function readIfPresent(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf-8");
	} catch (err) {
		if (isNotFound(err)) return null;
		throw new SyncError(`pull: cannot read ${file} (${errCode(err)})`, { cause: err });
	}
}

/**
 * Scans a directory that may not exist yet. A missing directory yields []; any other
 * failure (EACCES, EIO, ...) throws SyncError instead of being read as "empty".
 */
async function scanIfPresent(
	dir: string,
	allowlistFn: AllowlistFn,
	skipped?: string[],
): Promise<string[]> {
	try {
		await fs.access(dir);
	} catch (err) {
		if (isNotFound(err)) return [];
		throw new SyncError(`pull: cannot access ${dir} (${errCode(err)})`, { cause: err });
	}
	return scanDirectory(dir, allowlistFn, skipped);
}

/** Counts files under `dir` (0 when it does not exist); other failures throw SyncError. */
async function countFilesIfPresent(dir: string): Promise<number> {
	try {
		const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
		return entries.filter((e) => e.isFile()).length;
	} catch (err) {
		if (isNotFound(err)) return 0;
		throw new SyncError(`status: cannot read ${dir} (${errCode(err)})`, { cause: err });
	}
}

/**
 * Records what a real push would change for one repo file, without touching it.
 * Compares the content a push would write against the bytes currently on disk.
 */
async function planWrite(
	planned: FileChange[],
	repoRelPath: string,
	destPath: string,
	content: string,
): Promise<void> {
	let existing: Buffer;
	try {
		existing = await fs.readFile(destPath);
	} catch (err) {
		if (!isNotFound(err)) throw err;
		planned.push({ path: repoRelPath, type: "added" });
		return;
	}
	if (!existing.equals(Buffer.from(content))) planned.push({ path: repoRelPath, type: "modified" });
}

/**
 * Result of a syncPush operation.
 */
export interface SyncPushResult {
	filesUpdated: number;
	pushed: boolean;
	message: string;
	fileChanges: FileChange[];
	perEnvironment?: Record<string, { filesUpdated: number; fileChanges: FileChange[] }>;
	/** Errors encountered per environment (non-fatal). */
	errors?: Record<string, string>;
	/** True when --dry-run was used. */
	dryRun?: boolean;
	/** Symlinks skipped because they resolve outside the config dir ("<env>: <path>"). */
	skippedLinks?: string[];
	/** True when another ai-sync process held the sync lock; nothing was run. */
	lockBusy?: true;
	/** Secrets found in content a push would stage; the push was blocked. Never holds values. */
	secretFindings?: SecretFinding[];
	/** Files the scanner could not scan (binary, over 1 MiB, scanner error); pushed unscanned. */
	secretScanSkipped?: string[];
}

/**
 * Result of a syncPull operation.
 */
export interface SyncPullResult {
	backupDir: string;
	filesApplied: number;
	message: string;
	fileChanges: FileChange[];
	/** Files skipped because both local and remote had changes (merge conflict). */
	conflicts?: FileChange[];
	/** Conflict resolutions staged for review under <syncRepo>/.ai-sync/pending/. */
	staged?: StagedEntry[];
	perEnvironment?: Record<
		string,
		{
			filesApplied: number;
			fileChanges: FileChange[];
			conflicts?: FileChange[];
			staged?: StagedEntry[];
		}
	>;
	/** Errors encountered per environment (non-fatal). */
	errors?: Record<string, string>;
	/** True when --dry-run was used. */
	dryRun?: boolean;
	/** Result of tool provisioning, if manifest was found during pull. */
	provisioning?: ProvisionResult;
	/** Symlinks skipped because they resolve outside the config dir ("<env>: <path>"). */
	skippedLinks?: string[];
	/** True when another ai-sync process held the sync lock; nothing was run. */
	lockBusy?: true;
	/**
	 * Set when the remote could not be rebased onto the local sync repo. The pull stopped
	 * before any local config file was written; `files` are repo-relative conflicting paths.
	 */
	conflict?: { files: string[] };
}

/**
 * Represents a file change detected during sync status comparison.
 */
export interface FileChange {
	path: string;
	type: "modified" | "added" | "deleted";
}

/**
 * Result of a syncStatus operation.
 */
export interface SyncStatusResult {
	localModifications: FileChange[];
	remoteDrift: { ahead: number; behind: number };
	excludedCount: number;
	syncedCount: number;
	branch: string | null;
	tracking: string | null;
	isClean: boolean;
	hasRemote: boolean;
	perEnvironment?: Record<
		string,
		{ localModifications: FileChange[]; syncedCount: number; excludedCount: number }
	>;
}

/**
 * Resolves the effective config dir and home dir for a legacy SyncOptions.
 */
function resolveLegacyPaths(options: SyncOptions): {
	claudeDir: string;
	homeDir: string;
} {
	const claudeDir = options.claudeDir ?? path.join(options.homeDir ?? "", ".claude");
	const homeDir = options.homeDir ?? path.dirname(claudeDir);
	return { claudeDir, homeDir };
}

/**
 * Re-reads tools/sync-config.json after a pull. Plugins stay synced only if both
 * the pre-pull and post-pull configs enable them, so a pull that disables plugin
 * sync never touches the local plugins/ tree (re-enabling takes effect next pull).
 */
async function reloadSyncConfigAfterPull(
	syncRepoDir: string,
	before: SyncConfig,
): Promise<SyncConfig> {
	const after = await loadSyncConfig(syncRepoDir);
	// exclude is the union: a newly added exclusion protects local files at once, and a
	// removed one stops applying only on the following pull (same asymmetry as plugins).
	const exclude = [...(before.exclude ?? []), ...(after.exclude ?? [])];
	return {
		...after,
		plugins: before.plugins && after.plugins,
		...(exclude.length > 0 ? { exclude } : {}),
	};
}

/**
 * Returns the subdirectory within the sync repo for an environment.
 * v1 repos use the root (empty string), v2 repos use env.id.
 */
function getRepoSubdir(syncRepoDir: string, envId: string, version: 1 | 2): string {
	return version === 1 ? syncRepoDir : path.join(syncRepoDir, envId);
}

/**
 * Collects shared fragment file paths from the sync repo.
 * shared/ lives ONLY in the sync repo, not in any config dir.
 */
async function syncSharedDirectory(syncRepoDir: string): Promise<string[]> {
	const sharedDir = path.join(syncRepoDir, "shared");
	const changedFiles: string[] = [];
	// Absent is fine: shared/ doesn't exist yet. Unreadable/inaccessible throws SyncError.
	if (!(await pathExists(sharedDir, "shared dir", fsConstants.R_OK | fsConstants.X_OK))) {
		return changedFiles;
	}
	// Use scanDirectory from scanner.ts to get all files under shared/
	const sharedFiles = await scanDirectory(sharedDir);
	for (const relativePath of sharedFiles) {
		changedFiles.push(`shared/${relativePath}`);
	}
	return changedFiles;
}

/**
 * Builds the predicate deciding which sync-repo paths push may stage. Env
 * subdirectories (v2) go through that env's allowlist (so `plugins: false` and
 * `exclude` hold here too); v1 flat `plugins/` paths go through the default
 * allowlist. Everything else (README, tools/, shared/, ...) is only subject to
 * the global ignore (node_modules at any depth).
 */
function makeRepoStageFilter(
	envs: readonly Environment[],
	version: number,
	syncConfig: SyncConfig,
): (repoPath: string) => boolean {
	const envAllow = envs.map((env) => ({
		prefix: `${env.id}/`,
		allow: makeAllowlistFn(env, syncConfig),
	}));
	const defaultAllow = makeDefaultAllowlistFn(syncConfig);
	return (repoPath) => {
		if (isPathIgnored(repoPath, [])) return false;
		if (version === 2) {
			const match = envAllow.find((e) => repoPath.startsWith(e.prefix));
			if (match) return match.allow(repoPath.slice(match.prefix.length));
			return true;
		}
		return repoPath.startsWith("plugins/") ? defaultAllow(repoPath) : true;
	};
}

const UNTRACK_CHUNK = 100;

/**
 * Removes already-tracked node_modules paths from the index (`git rm --cached`),
 * leaving the working tree untouched. Returns the untracked paths.
 */
async function untrackIgnoredPaths(syncRepoDir: string): Promise<string[]> {
	const git = gitClient(syncRepoDir);
	const listed = await git.raw(["ls-files", "-z", "--", ":(glob)**/node_modules/**"]);
	const tracked = listed.split("\0").filter((p) => p.length > 0);
	for (let i = 0; i < tracked.length; i += UNTRACK_CHUNK) {
		await git.raw([
			"rm",
			"-r",
			"--cached",
			"--quiet",
			"--",
			...tracked.slice(i, i + UNTRACK_CHUNK),
		]);
	}
	return tracked;
}

/** A repo write deferred until the secret scan has passed. */
interface QueuedWrite {
	/** Environment the write belongs to; per-env failures are recorded, not thrown. */
	envId?: string;
	srcPath: string;
	destPath: string;
	repoPath: string;
	content: string;
	/** False when the repo already holds exactly this content (never re-scanned). */
	changed: boolean;
}

/** True when the repo file at `destPath` already holds exactly `content`. */
async function isUnchanged(
	destPath: string,
	content: string,
	repoPath: string,
	dirty: ReadonlySet<string>,
): Promise<boolean> {
	// Untracked or modified in git (e.g. left by an interrupted push): never skip the scan.
	if (dirty.has(repoPath)) return false;
	try {
		return (await fs.readFile(destPath)).equals(Buffer.from(content));
	} catch (err) {
		if (isNotFound(err)) return false;
		throw err;
	}
}

/** Message listing findings as `path:line ruleId`, never values. */
function formatSecretFindings(findings: readonly SecretFinding[]): string {
	const list = findings.map((f) => `${f.path}:${f.line} ${f.ruleId}`).join(", ");
	return `Push blocked: ${findings.length} secret finding(s): ${list}. Nothing was committed or pushed. Remove the secret, or add "ai-sync:allow-secret <ruleId>" on the same line for a deliberate false positive.`;
}

/** Reads repo files for scanning; files that vanished are skipped. */
async function readRepoFilesForScan(
	repoDir: string,
	paths: readonly string[],
): Promise<{ path: string; content: string }[]> {
	const files: { path: string; content: string }[] = [];
	for (const p of paths) {
		try {
			files.push({ path: p, content: await fs.readFile(path.join(repoDir, p), "utf8") });
		} catch (err) {
			if (!isNotFound(err)) throw err;
		}
	}
	return files;
}

function blockedPushResult(
	findings: SecretFinding[],
	errors: Record<string, string> | undefined,
	skippedLinks: string[],
	dryRun: boolean | undefined,
): SyncPushResult {
	return {
		filesUpdated: 0,
		pushed: false,
		message: formatSecretFindings(findings),
		fileChanges: [],
		errors: { ...errors, secrets: formatSecretFindings(findings) },
		secretFindings: findings,
		skippedLinks: skippedLinks.length > 0 ? skippedLinks : undefined,
		dryRun,
	};
}

/**
 * Pushes local config files to the sync repo and remote.
 */
export async function syncPush(options: SyncOptions): Promise<SyncPushResult> {
	const { syncRepoDir } = options;
	const syncConfig = await loadSyncConfig(syncRepoDir);

	// Check remote exists
	verboseLog(options, "Checking remote configuration...");
	const remoteConfigured = await hasRemote(syncRepoDir);
	if (!remoteConfigured) {
		throw new Error(
			`No remote configured. Add a remote with: git -C ${syncRepoDir} remote add origin <url>`,
		);
	}

	// Fetch and check if behind
	verboseLog(options, "Fetching from remote...");
	await fetchRemote(syncRepoDir);
	const preStatus = await getStatus(syncRepoDir);
	if (preStatus.behind > 0) {
		throw new Error(
			`Remote is ${preStatus.behind} commit(s) ahead of local. ` +
				"Run 'ai-sync pull' first to merge remote changes, then retry push.\n" +
				"If you have local conflicts, resolve them in the sync repo at: " +
				syncRepoDir,
		);
	}

	verboseLog(options, "Detecting repo version...");
	const version = await detectRepoVersion(syncRepoDir);
	verboseLog(options, `Repo version: v${version}`);
	const perEnvironment: Record<string, { filesUpdated: number; fileChanges: FileChange[] }> = {};
	const errors: Record<string, string> = {};
	const skippedLinks: string[] = [];
	/** Dry run only: changes a real push would stage, computed without writing. */
	const planned: FileChange[] = [];
	/** Writes and prunes held back until the secret scan passes (real push only). */
	const queued: QueuedWrite[] = [];
	const dirtyInRepo = new Set((await getStatus(syncRepoDir)).files.map((f) => f.path));
	const queuedRemovals: { envId?: string; target: string }[] = [];
	const envs = options.filterEnv
		? (options.environments ?? []).filter((e) => e.id === options.filterEnv)
		: (options.environments ?? []);

	if (envs.length > 0 && version === 2) {
		// v2 multi-environment mode
		for (const env of envs) {
			try {
				verboseLog(options, `Processing environment: ${env.id}`);
				const configDir = env.getConfigDir();
				const homeDir = options.homeDir ?? path.dirname(configDir);
				const repoSubdir = getRepoSubdir(syncRepoDir, env.id, 2);

				if (!(await pathExists(configDir, "config dir"))) {
					// Absent is fine: this harness is not installed on this machine, nothing to push.
					verboseLog(options, `Config dir not found for ${env.id}, skipping`);
					perEnvironment[env.id] = { filesUpdated: 0, fileChanges: [] };
					continue;
				}

				const allowlistFn = makeAllowlistFn(env, syncConfig);
				verboseLog(options, `Scanning ${configDir}...`);
				const skipped: string[] = [];
				const localFiles = await scanDirectory(configDir, allowlistFn, skipped);
				for (const s of skipped) skippedLinks.push(`${env.id}: ${s}`);
				verboseLog(options, `Found ${localFiles.length} files for ${env.id}`);

				// Dry run plans in memory (planned) and never writes to the sync repo.
				if (!options.dryRun) await fs.mkdir(repoSubdir, { recursive: true });
				const guardRepo = allowlistFn.followExternalSymlinks === false;
				const repoRootReal = guardRepo ? await resolveRootReal(repoSubdir) : "";
				for (const relativePath of localFiles) {
					const srcPath = path.join(configDir, relativePath);
					const destPath = path.join(repoSubdir, relativePath);
					if (guardRepo && (await destEscapesRoot(repoRootReal, destPath))) {
						skippedLinks.push(`${env.id}: ${relativePath}`);
						continue;
					}
					let content = await readLocalFile(srcPath);
					if (content === null) continue; // vanished since scan
					if (needsPathRewrite(relativePath, env)) {
						verboseLog(options, `Rewriting paths in ${relativePath}`);
						try {
							content = rewritePathsForRepo(content, homeDir, relativePath);
						} catch (err) {
							if (!(err instanceof PathRewriteError)) throw err;
							// Leave the existing repo copy untouched and keep going.
							errors[`${env.id}/${relativePath}`] = err.message;
							continue;
						}
					}
					const repoPath = `${env.id}/${relativePath}`;
					if (options.dryRun) await planWrite(planned, repoPath, destPath, content);
					queued.push({
						envId: env.id,
						srcPath,
						destPath,
						repoPath,
						content,
						changed: !(await isUnchanged(destPath, content, repoPath, dirtyInRepo)),
					});
				}

				// Delete files from repo subdir that no longer exist locally.
				// Absent is fine: a first push (or a dry run) has no repo subdir to prune yet.
				// Any other failure (unreadable dir, failed rm) propagates; it is never swallowed.
				if (await pathExists(repoSubdir, "repo dir")) {
					const repoFiles = await scanDirectory(repoSubdir, allowlistFn);
					const localFileSet = new Set(localFiles);
					for (const repoFile of repoFiles) {
						if (localFileSet.has(repoFile)) continue;
						// Never prune what a skipped external link hides locally.
						if (skipped.some((sk) => repoFile === sk || repoFile.startsWith(`${sk}/`))) continue;
						if (
							guardRepo &&
							(await destEscapesRoot(repoRootReal, path.join(repoSubdir, repoFile)))
						) {
							continue;
						}
						if (options.dryRun) {
							planned.push({ path: `${env.id}/${repoFile}`, type: "deleted" });
							continue;
						}
						queuedRemovals.push({ envId: env.id, target: path.join(repoSubdir, repoFile) });
					}
				}

				perEnvironment[env.id] = { filesUpdated: 0, fileChanges: [] };
			} catch (err) {
				// SyncError means an unsafe/unreadable state: abort the whole push loudly.
				if (err instanceof SyncError) throw err;
				errors[env.id] = err instanceof Error ? err.message : String(err);
				perEnvironment[env.id] = { filesUpdated: 0, fileChanges: [] };
			}
		}
	} else {
		// v1 flat mode or single-environment fallback
		verboseLog(options, "Using v1 flat mode");
		const { claudeDir, homeDir } = resolveLegacyPaths(options);
		verboseLog(options, `Scanning ${claudeDir}...`);
		const localFiles = await scanDirectory(claudeDir, makeDefaultAllowlistFn(syncConfig));
		verboseLog(options, `Found ${localFiles.length} files`);

		for (const relativePath of localFiles) {
			const srcPath = path.join(claudeDir, relativePath);
			const destPath = path.join(syncRepoDir, relativePath);
			let content = await readLocalFile(srcPath);
			if (content === null) continue; // vanished since scan
			if (path.basename(relativePath) === "settings.json") {
				verboseLog(options, "Rewriting paths in settings.json");
				content = rewritePathsForRepo(content, homeDir);
			}
			if (options.dryRun) await planWrite(planned, relativePath, destPath, content);
			queued.push({
				srcPath,
				destPath,
				repoPath: relativePath,
				content,
				changed: !(await isUnchanged(destPath, content, relativePath, dirtyInRepo)),
			});
		}

		// Delete files from repo that no longer exist locally
		const repoFiles = await scanDirectory(syncRepoDir, makeDefaultAllowlistFn(syncConfig));
		const localFileSet = new Set(localFiles);
		for (const repoFile of repoFiles) {
			if (localFileSet.has(repoFile)) continue;
			if (options.dryRun) {
				planned.push({ path: repoFile, type: "deleted" });
				continue;
			}
			verboseLog(options, `Removing deleted file: ${repoFile}`);
			queuedRemovals.push({ target: path.join(syncRepoDir, repoFile) });
		}
	}

	// Scan the exact content a push would put in the repo, before any repo write, commit or push.
	// A dry run runs the same scan and reports the same findings.
	const scan = await scanForSecrets(
		queued.filter((q) => q.changed).map((q) => ({ path: q.repoPath, content: q.content })),
	);
	if (scan.findings.length > 0) {
		return blockedPushResult(scan.findings, errors, skippedLinks, options.dryRun);
	}
	const scanSkipped = [...scan.skipped];

	if (!options.dryRun) {
		// Same failure policy as before the scan existed: a per-env I/O failure is recorded in
		// errors (that env stops), SyncError and v1 failures abort the push.
		const failedEnvs = new Set<string>();
		const guarded = async (envId: string | undefined, op: () => Promise<void>): Promise<void> => {
			if (envId !== undefined && failedEnvs.has(envId)) return;
			try {
				await op();
			} catch (err) {
				if (envId === undefined || err instanceof SyncError) throw err;
				failedEnvs.add(envId);
				errors[envId] = err instanceof Error ? err.message : String(err);
			}
		};
		for (const q of queued) {
			await guarded(q.envId, async () => {
				await fs.mkdir(path.dirname(q.destPath), { recursive: true });
				await writeFilePreservingMode(q.srcPath, q.destPath, q.content);
			});
		}
		for (const r of queuedRemovals) {
			await guarded(r.envId, () => fs.rm(r.target, { force: true }));
		}
	}

	const hasErrors = Object.keys(errors).length > 0;
	const errorsResult = hasErrors ? errors : undefined;

	if (options.dryRun) {
		const fileChanges = planned;
		if (envs.length > 0 && version === 2) {
			for (const env of envs) {
				const prefix = `${env.id}/`;
				const envChanges = fileChanges.filter((c) => c.path.startsWith(prefix));
				perEnvironment[env.id] = {
					filesUpdated: envChanges.length,
					fileChanges: envChanges.map((c) => ({ ...c, path: c.path.slice(prefix.length) })),
				};
			}
		}
		return {
			filesUpdated: fileChanges.length,
			pushed: false,
			message:
				fileChanges.length === 0
					? "Dry run: no changes detected"
					: `Dry run: ${fileChanges.length} file(s) would be pushed`,
			fileChanges,
			perEnvironment: Object.keys(perEnvironment).length > 0 ? perEnvironment : undefined,
			errors: errorsResult,
			skippedLinks: skippedLinks.length > 0 ? skippedLinks : undefined,
			dryRun: true,
		};
	}

	// Untrack node_modules trees committed by older versions (index only, disk untouched).
	await untrackIgnoredPaths(syncRepoDir);

	// Check git status
	verboseLog(options, "Checking git status...");
	const status = await getStatus(syncRepoDir);
	if (status.isClean()) {
		if (status.ahead > 0) {
			await pushToRemote(syncRepoDir);
			return {
				filesUpdated: 0,
				pushed: true,
				message: "Pushed previously committed changes to remote",
				fileChanges: [],
				perEnvironment: Object.keys(perEnvironment).length > 0 ? perEnvironment : undefined,
				errors: errorsResult,
				skippedLinks: skippedLinks.length > 0 ? skippedLinks : undefined,
				dryRun: options.dryRun,
			};
		}
		return {
			filesUpdated: 0,
			pushed: false,
			message: "No changes to push",
			fileChanges: [],
			perEnvironment: Object.keys(perEnvironment).length > 0 ? perEnvironment : undefined,
			errors: errorsResult,
			skippedLinks: skippedLinks.length > 0 ? skippedLinks : undefined,
			dryRun: options.dryRun,
		};
	}

	// Only allowlisted paths are ever staged; staged deletions (untracking) still count.
	const isStageable = makeRepoStageFilter(envs, version, syncConfig);
	const stageFiles = status.files.filter((f) => isStageable(f.path) || f.index === "D");

	// Build file change list from git status
	const fileChanges: FileChange[] = stageFiles.map((f) => ({
		path: f.path,
		type:
			f.working_dir === "?"
				? "added"
				: f.working_dir === "D" || f.index === "D"
					? "deleted"
					: "modified",
	}));

	// Update per-environment stats
	if (envs.length > 0 && version === 2) {
		for (const env of envs) {
			const prefix = `${env.id}/`;
			const envChanges = fileChanges.filter((c) => c.path.startsWith(prefix));
			perEnvironment[env.id] = {
				filesUpdated: envChanges.length,
				fileChanges: envChanges.map((c) => ({
					...c,
					path: c.path.slice(prefix.length),
				})),
			};
		}
	}

	// Stage, commit, push
	verboseLog(options, `Staging ${fileChanges.length} file(s)...`);
	const sharedFiles = await syncSharedDirectory(syncRepoDir);
	const filesToStage = [
		...new Set([
			...stageFiles.filter((f) => isStageable(f.path)).map((f) => f.path),
			...sharedFiles,
		]),
	];

	// Tool discovery (non-fatal)
	if (!options.skipDiscovery) {
		try {
			const enabledEnvs = options.environments ?? [];
			const claudeEnv = enabledEnvs.find((e) => e.id === "claude");
			if (claudeEnv) {
				const settingsPath = path.join(claudeEnv.getConfigDir(), "settings.json");
				const pluginsPath = path.join(
					claudeEnv.getConfigDir(),
					"plugins",
					"installed_plugins.json",
				);
				const tools = await discoverTools({ settingsPath, pluginsPath });
				if (tools.length > 0) {
					const manifest = {
						version: 1 as const,
						discoveredAt: new Date().toISOString(),
						sourcePlatform: process.platform as "darwin" | "linux" | "win32",
						tools,
						autoInstall: false,
					};
					await writeManifest(manifest, syncRepoDir);
					filesToStage.push("tools/manifest.json");
				}
			}
		} catch (err) {
			// Discovery errors are non-fatal — log and continue
			if (options.verbose) {
				console.warn("Tool discovery warning:", err);
			}
		}
	}

	// Auto-upgrade to v3 when fragments or tools are present
	const repoVersion = await detectRepoVersion(syncRepoDir);
	const hasFragments = sharedFiles.length > 0;
	const hasTools = filesToStage.includes("tools/manifest.json");
	if (repoVersion === 2 && (hasFragments || hasTools)) {
		await migrateToV3(syncRepoDir);
		filesToStage.push(".sync-version");
	}

	// Repo content the queued scan did not cover (hand-edited shared fragments, tool manifest):
	// scan what is about to be staged. Nothing is written back or reverted here; the files are
	// the user's own, so the push just stops before staging, committing or pushing.
	const covered = new Set(queued.filter((q) => q.changed).map((q) => q.repoPath));
	const changedInRepo = new Set(stageFiles.map((f) => f.path));
	const stageScan = await scanForSecrets(
		await readRepoFilesForScan(
			syncRepoDir,
			filesToStage.filter(
				(f) => !covered.has(f) && (changedInRepo.has(f) || f === "tools/manifest.json"),
			),
		),
	);
	scanSkipped.push(...stageScan.skipped);
	if (stageScan.findings.length > 0) {
		return blockedPushResult(stageScan.findings, errorsResult, skippedLinks, options.dryRun);
	}

	if (filesToStage.length > 0) {
		await addFiles(syncRepoDir, filesToStage);
	}
	const afterStage = await getStatus(syncRepoDir);
	if (afterStage.staged.length === 0 && afterStage.ahead === 0) {
		return {
			filesUpdated: 0,
			pushed: false,
			message: "No changes to push",
			fileChanges: [],
			perEnvironment: undefined,
			errors: errorsResult,
			skippedLinks: skippedLinks.length > 0 ? skippedLinks : undefined,
			dryRun: options.dryRun,
		};
	}
	if (afterStage.staged.length > 0) {
		verboseLog(options, "Committing...");
		await commitFiles(syncRepoDir, "sync: update config");
	}
	verboseLog(options, "Pushing to remote...");
	await pushToRemote(syncRepoDir);

	return {
		filesUpdated: fileChanges.length,
		pushed: true,
		message: `Pushed ${fileChanges.length} files to remote`,
		secretScanSkipped: scanSkipped.length > 0 ? scanSkipped : undefined,
		fileChanges,
		perEnvironment: Object.keys(perEnvironment).length > 0 ? perEnvironment : undefined,
		errors: errorsResult,
		skippedLinks: skippedLinks.length > 0 ? skippedLinks : undefined,
	};
}

/**
 * Resolves a config root once per environment per run. Returns "" when the root does not
 * exist (nothing can escape it) and null when it cannot be inspected (EACCES etc.),
 * which makes destEscapesRoot fail closed.
 */
async function resolveRootReal(configDir: string): Promise<string | null> {
	try {
		return await fs.realpath(configDir);
	} catch (err) {
		return isNotFound(err) ? "" : null;
	}
}

function isNotFound(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * True when `destPath` (or its deepest existing ancestor) resolves outside the root
 * (as returned by resolveRootReal), or is a dangling symlink, so a write/remove there
 * would go through a link. Fails closed (true) on errors other than "does not exist".
 */
async function destEscapesRoot(rootReal: string | null, destPath: string): Promise<boolean> {
	if (rootReal === null) return true;
	if (rootReal === "") return false;
	let current = destPath;
	for (;;) {
		try {
			const real = await fs.realpath(current);
			const rel = path.relative(rootReal, real);
			return !(
				rel === "" ||
				(rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
			);
		} catch (err) {
			if (!isNotFound(err)) return true;
			try {
				if ((await fs.lstat(current)).isSymbolicLink()) return true;
			} catch (lerr) {
				if (!isNotFound(lerr)) return true;
				// does not exist; check the parent
			}
		}
		const parent = path.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

/**
 * Fetches and rebases the sync repo under a crash-recovery journal.
 * Returns the conflicting paths when the rebase conflicts (repo left untouched, journal
 * cleared), or the new HEAD once the repo holds the remote state and the journal is at
 * "applying".
 * The caller clears the journal after local files are applied; a crash before that leaves
 * it for `recoverIfInterrupted` on the next pull.
 */
async function rebaseUnderJournal(
	syncRepoDir: string,
): Promise<{ conflictFiles: string[] } | { head: string }> {
	const preHead = (await gitClient(syncRepoDir).revparse(["HEAD"])).trim();
	await beginJournal(
		{ op: "pull", startedAt: new Date().toISOString(), preHead, phase: "fetched" },
		syncRepoDir,
	);
	let outcome: Awaited<ReturnType<typeof fetchAndRebase>>;
	try {
		outcome = await fetchAndRebase(syncRepoDir);
	} catch (error) {
		await clearJournal();
		throw error;
	}
	if (outcome.kind === "conflict") {
		await clearJournal();
		return { conflictFiles: outcome.files };
	}
	await advanceJournal("applying");
	return { head: outcome.kind === "up-to-date" ? outcome.head : outcome.to };
}

/** Result of a pull that stopped on a rebase conflict before applying anything. */
function conflictPullResult(files: string[], options: SyncOptions): SyncPullResult {
	return {
		backupDir: "",
		filesApplied: 0,
		message: `Pull stopped: ${files.length} file(s) conflict with the remote; nothing was applied`,
		fileChanges: [],
		conflict: { files },
		dryRun: options.dryRun,
	};
}

/** Repo paths of one environment that were in the clone before the pull and no longer are. */
async function goneFromClone(
	syncRepoDir: string,
	envId: string,
	prePullContents: ReadonlyMap<string, ReadonlyMap<string, string>>,
): Promise<string[]> {
	const dir = getRepoSubdir(syncRepoDir, envId, 2);
	const gone: string[] = [];
	for (const f of prePullContents.get(envId)?.keys() ?? []) {
		// Runs while a failure is handled: a file that cannot be checked is held too, never thrown.
		const present = await fs.access(path.join(dir, f)).then(
			() => true,
			() => false,
		);
		if (!present) gone.push(`${envId}/${f}`);
	}
	return gone;
}

/**
 * Pulls remote changes into local config directories.
 */
export async function syncPull(options: SyncOptions): Promise<SyncPullResult> {
	const { syncRepoDir } = options;
	if (!options.dryRun) {
		const recovery = await recoverIfInterrupted(syncRepoDir);
		if (recovery !== null) {
			verboseLog(
				options,
				`Recovered an interrupted ${recovery.op ?? "sync"} run (reset: ${recovery.reset}${
					recovery.skipped ? `, skipped: ${recovery.skipped}` : ""
				})`,
			);
		}
	}
	let syncConfig = await loadSyncConfig(syncRepoDir);

	// Check remote exists
	verboseLog(options, "Checking remote configuration...");
	const remoteConfigured = await hasRemote(syncRepoDir);
	if (!remoteConfigured) {
		throw new Error(
			`No remote configured. Add a remote with: git -C ${syncRepoDir} remote add origin <url>`,
		);
	}

	verboseLog(options, "Detecting repo version...");
	const version = await detectRepoVersion(syncRepoDir);
	verboseLog(options, `Repo version: v${version}`);
	const allFileChanges: FileChange[] = [];
	const allConflicts: FileChange[] = [];
	const allStaged: StagedEntry[] = [];
	let backup: PullBackup | undefined;
	let totalApplied = 0;
	/** True once this run owns a journal that must be cleared after files are applied. */
	let journalOpen = false;
	const perEnvironment: Record<
		string,
		{
			filesApplied: number;
			fileChanges: FileChange[];
			conflicts?: FileChange[];
			staged?: StagedEntry[];
		}
	> = {};

	// Load merge config + resolver lazily — defaults disable AI merge.
	let mergeConfig: MergeConfig;
	try {
		mergeConfig = await loadMergeConfig(syncRepoDir);
	} catch (err) {
		verboseLog(
			options,
			`Invalid tools/merge-config.json — disabling AI merge: ${(err as Error).message}`,
		);
		mergeConfig = defaultMergeConfig();
	}
	let mergeResolver: MergeResolver | undefined;
	if (mergeConfig.enabled) {
		try {
			mergeResolver = createAdapter(mergeConfig.resolver);
		} catch (err) {
			verboseLog(options, `Failed to construct adapter: ${(err as Error).message}`);
			mergeConfig = { ...mergeConfig, enabled: false };
		}
	}
	const skippedLinks: string[] = [];
	const errors: Record<string, string> = {};
	/** Files the remote deleted in a tool whose pull failed: the next pull has no base for them. */
	const missedDeletions: string[] = [];
	const envs = options.filterEnv
		? (options.environments ?? []).filter((e) => e.id === options.filterEnv)
		: (options.environments ?? []);

	// A forced pull takes the repo's version of held files too. One the remote deleted is already
	// gone from the clone, so it is put back into the base below to have its deletion applied.
	const heldBefore = options.force ? await readHeld(syncRepoDir) : [];

	if (envs.length > 0 && version === 2) {
		// v2 multi-environment mode

		// Phase 1: Snapshot repo state BEFORE pull for 3-way merge detection
		const prePullContents = new Map<string, Map<string, string>>();
		for (const env of envs) {
			const repoSubdir = getRepoSubdir(syncRepoDir, env.id, 2);
			const allowlistFn = makeAllowlistFn(env, syncConfig);
			const base = options.catchUp?.get(env.id);
			if (base) {
				// A base that is gone (rewritten history) only means deletions go unnoticed.
				const old = await readTreeAt(syncRepoDir, base, env.id).catch(
					() => new Map<string, string>(),
				);
				prePullContents.set(env.id, new Map([...old].filter(([f]) => allowlistFn(f))));
				continue;
			}
			const contents = new Map<string, string>();
			// A repo subdir that does not exist yet yields no files; other errors throw.
			for (const f of await scanIfPresent(repoSubdir, allowlistFn)) {
				const content = await readIfPresent(path.join(repoSubdir, f));
				if (content !== null) contents.set(f, content);
			}
			for (const held of heldBefore) {
				if (!held.startsWith(`${env.id}/`)) continue;
				const f = held.slice(env.id.length + 1);
				if (!contents.has(f)) contents.set(f, "");
			}
			prePullContents.set(env.id, contents);
		}

		// Backed up only right before the first local write, so a pull with nothing to apply
		// leaves no backup. `syncConfig` is read late: the pull may reload it.
		const sources = envs.map((env) => ({
			label: env.id,
			dir: env.getConfigDir(),
			subdir: env.id,
			// A config dir that does not exist (environment not installed) yields no files.
			listFiles: () => scanIfPresent(env.getConfigDir(), makeAllowlistFn(env, syncConfig)),
		}));
		const backupBaseDir = path.join(path.dirname(syncRepoDir), ".ai-sync-backups");
		const envBackup = new PullBackup(syncRepoDir, backupBaseDir, sources);
		backup = envBackup;
		const applyFile = async (srcPath: string, destPath: string, content: string) => {
			await envBackup.ensure();
			await fs.mkdir(path.dirname(destPath), { recursive: true });
			await writeFilePreservingMode(srcPath, destPath, content);
		};

		// Phase 2: Pull
		if (!options.dryRun) {
			await assertBackupPossible(backupBaseDir, sources);

			// Fetch + rebase under the journal; a conflict stops before any local write
			verboseLog(options, "Pulling from remote...");
			const rebase = await rebaseUnderJournal(syncRepoDir);
			if ("conflictFiles" in rebase) return conflictPullResult(rebase.conflictFiles, options);
			envBackup.rebasedHead = rebase.head;
			journalOpen = true;
			syncConfig = await reloadSyncConfigAfterPull(syncRepoDir, syncConfig);
		} else {
			// Dry-run: fetch to see what's available but don't pull
			verboseLog(options, "Fetching from remote (dry-run)...");
			await fetchRemote(syncRepoDir);
		}

		// Phase 3: Apply files per environment with merge detection
		for (const env of envs) {
			try {
				verboseLog(options, `Processing environment: ${env.id}`);
				const configDir = env.getConfigDir();
				const force = options.force || options.catchUp?.has(env.id);
				const homeDir = options.homeDir ?? path.dirname(configDir);
				const repoSubdir = getRepoSubdir(syncRepoDir, env.id, 2);
				const allowlistFn = makeAllowlistFn(env, syncConfig);
				const envChanges: FileChange[] = [];
				const envConflicts: FileChange[] = [];
				const envStaged: StagedEntry[] = [];
				const prePull = prePullContents.get(env.id) ?? new Map<string, string>();

				let repoFiles: string[] = [];
				const inRepo = await pathExists(repoSubdir, "repo directory", fsConstants.F_OK, "pull");
				// Git drops an empty directory: with a base, the remote deleted the tool's last files.
				// A re-enabled tool without repo files is pushed instead (see firstEnable).
				if (!inRepo && (prePull.size === 0 || options.catchUp?.has(env.id))) {
					// No files for this environment in repo
					perEnvironment[env.id] = { filesApplied: 0, fileChanges: [] };
					continue;
				}
				const skipped: string[] = [];
				if (inRepo) repoFiles = await scanDirectory(repoSubdir, allowlistFn, skipped);
				for (const s of skipped) skippedLinks.push(`${env.id}: ${s}`);

				verboseLog(options, `Found ${repoFiles.length} files in repo for ${env.id}`);

				if (!options.dryRun) {
					await fs.mkdir(configDir, { recursive: true });
				}

				const repoFileSet = new Set(repoFiles);
				const configRootReal = await resolveRootReal(configDir);

				for (const relativePath of repoFiles) {
					const srcPath = path.join(repoSubdir, relativePath);
					const destPath = path.join(configDir, relativePath);
					if (
						!allowlistFn.followExternalSymlinks &&
						(await destEscapesRoot(configRootReal, destPath))
					) {
						skippedLinks.push(`${env.id}: ${relativePath}`);
						continue;
					}
					const rewrite = needsPathRewrite(relativePath, env);
					let remoteContent = await fs.readFile(srcPath, "utf-8");
					if (rewrite) {
						verboseLog(options, `Expanding paths in ${relativePath}`);
						try {
							remoteContent = expandPathsForLocal(remoteContent, homeDir, relativePath);
						} catch (err) {
							if (!(err instanceof PathRewriteError)) throw err;
							// Leave the local copy untouched and keep going.
							errors[`${env.id}/${relativePath}`] = err.message;
							continue;
						}
					}

					// Read local file content
					// Absent locally means the remote file is new here; other errors throw.
					const localContent = await readIfPresent(destPath);

					// Get pre-pull base content (expanded for comparison)
					const rawBase = prePull.get(relativePath);
					let baseContent: string | null = null;
					if (rawBase !== undefined) {
						try {
							baseContent = rewrite ? expandPathsForLocal(rawBase, homeDir, relativePath) : rawBase;
						} catch (err) {
							if (!(err instanceof PathRewriteError)) throw err;
							// A bad historical base must not block applying the remote.
							baseContent = null;
						}
					}

					if (localContent === null || baseContent === null) {
						// New file from remote or first sync — apply it
						const changeType: FileChange["type"] = localContent === null ? "added" : "modified";
						const needsWrite = localContent === null || localContent !== remoteContent;
						if (needsWrite) {
							if (!options.dryRun) await applyFile(srcPath, destPath, remoteContent);
							envChanges.push({ path: relativePath, type: changeType });
							allFileChanges.push({
								path: `${env.id}/${relativePath}`,
								type: changeType,
							});
						}
					} else {
						// File exists both locally and in repo pre-pull: 3-way merge
						const localChanged = localContent !== baseContent;
						const remoteChanged = remoteContent !== baseContent;

						if (!localChanged) {
							// No local modifications — safe to apply remote
							if (remoteChanged) {
								if (!options.dryRun) await applyFile(srcPath, destPath, remoteContent);
								envChanges.push({ path: relativePath, type: "modified" });
								allFileChanges.push({
									path: `${env.id}/${relativePath}`,
									type: "modified",
								});
							}
						} else if (!remoteChanged && !force) {
							// Only local changes — keep local version
							verboseLog(options, `Keeping local changes: ${relativePath}`);
						} else if (force) {
							// Local drifted + --force — overwrite with remote, whether or not
							// the remote changed since the last pull
							if (!options.dryRun) await applyFile(srcPath, destPath, remoteContent);
							envChanges.push({ path: relativePath, type: "modified" });
							allFileChanges.push({
								path: `${env.id}/${relativePath}`,
								type: "modified",
							});
						} else {
							// Both changed — conflict. Try AI-assisted merge if enabled;
							// otherwise (or on any resolver failure) fall back to keep-local.
							let aiHandled = false;
							if (mergeConfig.enabled && mergeResolver) {
								const merge = await tryAiMerge(
									{
										relativePath,
										envName: env.id,
										base: baseContent,
										local: localContent,
										remote: remoteContent,
									},
									{
										config: mergeConfig,
										resolver: mergeResolver,
										syncRepoDir,
										warn: (m) => verboseLog(options, m),
									},
								);
								if (merge.kind === "staged") {
									envStaged.push(merge.entry);
									allStaged.push(merge.entry);
									aiHandled = true;
								} else if (merge.kind === "applied") {
									if (!options.dryRun) await applyFile(srcPath, destPath, merge.mergedContent);
									envChanges.push({ path: relativePath, type: "modified" });
									allFileChanges.push({
										path: `${env.id}/${relativePath}`,
										type: "modified",
									});
									aiHandled = true;
								}
							}
							if (!aiHandled) {
								verboseLog(options, `Conflict (keeping local): ${relativePath}`);
								envConflicts.push({ path: relativePath, type: "modified" });
								allConflicts.push({
									path: `${env.id}/${relativePath}`,
									type: "modified",
								});
							}
						}
					}
				}

				// Handle deletions: remove local files no longer in repo
				if (!options.dryRun) {
					const localFiles = await scanIfPresent(configDir, allowlistFn);
					for (const localFile of localFiles) {
						if (!repoFileSet.has(localFile)) {
							const wasInRepo = prePull.has(localFile);
							if (!wasInRepo) {
								// Never in repo — local-only file, leave it alone
								continue;
							}
							if (
								!allowlistFn.followExternalSymlinks &&
								(await destEscapesRoot(configRootReal, path.join(configDir, localFile)))
							) {
								skippedLinks.push(`${env.id}: ${localFile}`);
								continue;
							}
							// Remote deleted this file — check for local modifications
							let localModified = false;
							// A file that vanished since the scan counts as unmodified.
							const localData = await readIfPresent(path.join(configDir, localFile));
							if (localData !== null) {
								const rawBase = prePull.get(localFile);
								let baseData = rawBase;
								if (rawBase !== undefined && needsPathRewrite(localFile, env)) {
									try {
										baseData = expandPathsForLocal(rawBase, homeDir, localFile);
									} catch (err) {
										if (!(err instanceof PathRewriteError)) throw err;
										baseData = undefined; // unusable base: treat as locally modified
									}
								}
								localModified = localData !== baseData;
							}

							if (localModified && !force) {
								verboseLog(options, `Conflict (remote deleted, local modified): ${localFile}`);
								envConflicts.push({
									path: localFile,
									type: "deleted",
								});
								allConflicts.push({
									path: `${env.id}/${localFile}`,
									type: "deleted",
								});
							} else {
								await envBackup.ensure();
								await fs.rm(path.join(configDir, localFile));
								envChanges.push({
									path: localFile,
									type: "deleted",
								});
								allFileChanges.push({
									path: `${env.id}/${localFile}`,
									type: "deleted",
								});
							}
						}
					}
				}

				totalApplied += repoFiles.length;
				perEnvironment[env.id] = {
					filesApplied: repoFiles.length,
					fileChanges: envChanges,
					conflicts: envConflicts.length > 0 ? envConflicts : undefined,
					staged: envStaged.length > 0 ? envStaged : undefined,
				};
			} catch (err) {
				if (err instanceof PullBackupError) throw err;
				errors[env.id] = err instanceof Error ? err.message : String(err);
				missedDeletions.push(...(await goneFromClone(syncRepoDir, env.id, prePullContents)));
				perEnvironment[env.id] = { filesApplied: 0, fileChanges: [] };
			}
		}
	} else {
		// v1 flat mode or single-environment fallback
		verboseLog(options, "Using v1 flat mode");
		const { claudeDir, homeDir } = resolveLegacyPaths(options);

		// Snapshot repo state before pull for merge detection
		const v1PrePull = new Map<string, string>();
		const prePullFiles = await scanIfPresent(syncRepoDir, makeDefaultAllowlistFn(syncConfig));
		for (const f of prePullFiles) {
			const content = await readIfPresent(path.join(syncRepoDir, f));
			if (content !== null) v1PrePull.set(f, content);
		}
		for (const f of heldBefore) if (!v1PrePull.has(f)) v1PrePull.set(f, "");

		// Fallback: check if old backup dir exists (migration from claude-sync)
		const oldBackupDir = path.join(path.dirname(syncRepoDir), ".claude-sync-backups");
		const hasOldBackupDir = await pathExists(
			oldBackupDir,
			"backup directory",
			fsConstants.F_OK,
			"pull",
		);
		const sources = [
			{
				label: claudeDir,
				dir: claudeDir,
				subdir: "",
				// v1 has a single config dir, so a missing one is a failed backup.
				listFiles: () => scanDirectory(claudeDir, makeDefaultAllowlistFn(syncConfig)),
			},
		];
		const backupBaseDir = hasOldBackupDir
			? oldBackupDir
			: path.join(path.dirname(syncRepoDir), ".ai-sync-backups");
		// Backed up only right before the first local write (see the v2 branch above).
		const flatBackup = new PullBackup(syncRepoDir, backupBaseDir, sources);
		backup = flatBackup;
		const applyFile = async (srcPath: string, destPath: string, content: string) => {
			await flatBackup.ensure();
			await fs.mkdir(path.dirname(destPath), { recursive: true });
			await writeFilePreservingMode(srcPath, destPath, content);
		};
		await assertBackupPossible(backupBaseDir, sources);

		// Fetch + rebase under the journal; a conflict stops before any local write
		verboseLog(options, "Pulling from remote...");
		const rebase = await rebaseUnderJournal(syncRepoDir);
		if ("conflictFiles" in rebase) return conflictPullResult(rebase.conflictFiles, options);
		flatBackup.rebasedHead = rebase.head;
		journalOpen = true;
		syncConfig = await reloadSyncConfigAfterPull(syncRepoDir, syncConfig);

		// Scan repo for files to apply
		verboseLog(options, "Scanning repo for files to apply...");
		const repoFiles = await scanDirectory(syncRepoDir, makeDefaultAllowlistFn(syncConfig));
		verboseLog(options, `Found ${repoFiles.length} files in repo`);
		const repoFileSet = new Set(repoFiles);

		for (const relativePath of repoFiles) {
			const srcPath = path.join(syncRepoDir, relativePath);
			const destPath = path.join(claudeDir, relativePath);
			const isSettings = path.basename(relativePath) === "settings.json";
			let remoteContent = await fs.readFile(srcPath, "utf-8");
			if (isSettings) {
				remoteContent = expandPathsForLocal(remoteContent, homeDir);
			}

			// Read local file
			const localContent = await readIfPresent(destPath);

			// Get pre-pull base (expanded for comparison)
			const rawBase = v1PrePull.get(relativePath);
			const baseContent =
				rawBase !== undefined && isSettings
					? expandPathsForLocal(rawBase, homeDir)
					: (rawBase ?? null);

			if (localContent === null || baseContent === null) {
				// New file — apply
				const changeType: FileChange["type"] = localContent === null ? "added" : "modified";
				const needsWrite = localContent === null || localContent !== remoteContent;
				if (needsWrite) {
					await applyFile(srcPath, destPath, remoteContent);
					allFileChanges.push({ path: relativePath, type: changeType });
				}
			} else {
				const localChanged = localContent !== baseContent;
				const remoteChanged = remoteContent !== baseContent;

				if (!localChanged) {
					if (remoteChanged) {
						await applyFile(srcPath, destPath, remoteContent);
						allFileChanges.push({ path: relativePath, type: "modified" });
					}
				} else if (!remoteChanged && !options.force) {
					verboseLog(options, `Keeping local changes: ${relativePath}`);
				} else if (options.force) {
					await applyFile(srcPath, destPath, remoteContent);
					allFileChanges.push({ path: relativePath, type: "modified" });
				} else {
					verboseLog(options, `Conflict (keeping local): ${relativePath}`);
					allConflicts.push({ path: relativePath, type: "modified" });
				}
			}
		}

		// Remove local files that no longer exist in the repo (propagate deletions)
		const localFiles = await scanDirectory(claudeDir, makeDefaultAllowlistFn(syncConfig));
		for (const localFile of localFiles) {
			if (!repoFileSet.has(localFile)) {
				const wasInRepo = v1PrePull.has(localFile);
				if (!wasInRepo) continue;

				let localModified = false;
				// A file that vanished since the scan counts as unmodified.
				const localData = await readIfPresent(path.join(claudeDir, localFile));
				if (localData !== null) {
					const rawBase = v1PrePull.get(localFile);
					const isSettings = path.basename(localFile) === "settings.json";
					let baseData = rawBase;
					if (rawBase !== undefined && isSettings) {
						try {
							baseData = expandPathsForLocal(rawBase, homeDir);
						} catch (err) {
							if (!(err instanceof PathRewriteError)) throw err;
							baseData = undefined; // unusable base: treat as locally modified
						}
					}
					localModified = localData !== baseData;
				}

				if (localModified && !options.force) {
					verboseLog(options, `Conflict (remote deleted, local modified): ${localFile}`);
					allConflicts.push({ path: localFile, type: "deleted" });
				} else {
					await flatBackup.ensure();
					await fs.rm(path.join(claudeDir, localFile));
					allFileChanges.push({ path: localFile, type: "deleted" });
				}
			}
		}

		totalApplied = repoFiles.length;
	}

	// Recorded whenever the clone moved (a flat repo moves on a dry run too), while the journal is
	// open: a crash in between is recovered by the next pull.
	if (journalOpen) {
		await addHeld(syncRepoDir, [
			...allConflicts.map((c) => c.path),
			...allStaged.map((s) => (version === 2 ? `${s.envName}/${s.relativePath}` : s.relativePath)),
			...Object.keys(errors),
			...missedDeletions,
		]);
	}

	if (journalOpen) await clearJournal();

	const backupDir = backup?.dir ?? "";
	const hasErrors = Object.keys(errors).length > 0;

	const conflictSuffix =
		allConflicts.length > 0
			? ` (${allConflicts.length} conflict(s) — local changes preserved, push first then pull)`
			: "";

	// Tool provisioning (non-fatal, skipped on dry-run and when noProvision is set)
	let provisioningResult: ProvisionResult | undefined;
	if (!options.noProvision && !options.dryRun) {
		const manifestPath = path.join(syncRepoDir, "tools", "manifest.json");
		try {
			const manifestContent = await fs.readFile(manifestPath, "utf-8");
			const manifest = ToolManifestSchema.parse(JSON.parse(manifestContent));
			if (manifest.tools.length > 0) {
				const preflight = await preflightCheck(manifest);
				if (!preflight.ok) {
					provisioningResult = {
						installed: [],
						skipped: [],
						failed: [],
						commands: [],
						rolledBack: true,
						rollbackPartial: false,
					};
				} else {
					provisioningResult = await provision({
						manifest,
						autoInstall: manifest.autoInstall,
						backupDir,
					});
				}
			}
		} catch (provErr) {
			// No manifest or invalid — log in verbose mode
			if (options.verbose) {
				console.warn(
					pc.yellow(
						`  [verbose] Provisioning skipped: ${provErr instanceof Error ? provErr.message : String(provErr)}`,
					),
				);
			}
		}
	}

	return {
		backupDir,
		filesApplied: totalApplied,
		message: options.dryRun
			? `Dry run: ${allFileChanges.length} file(s) would be applied${conflictSuffix}`
			: allFileChanges.length === 0 && backupDir === "" && !hasErrors
				? `No local files changed; no backup needed${conflictSuffix}`
				: `Applied ${totalApplied} files from remote.${
						backupDir === "" ? "" : ` Backup at: ${backupDir}`
					}${conflictSuffix}`,
		fileChanges: allFileChanges,
		conflicts: allConflicts.length > 0 ? allConflicts : undefined,
		staged: allStaged.length > 0 ? allStaged : undefined,
		perEnvironment: Object.keys(perEnvironment).length > 0 ? perEnvironment : undefined,
		errors: hasErrors ? errors : undefined,
		skippedLinks: skippedLinks.length > 0 ? skippedLinks : undefined,
		dryRun: options.dryRun,
		provisioning: provisioningResult,
	};
}

/**
 * Compares local config, sync repo, and remote for status.
 */
export async function syncStatus(options: SyncOptions): Promise<SyncStatusResult> {
	const { syncRepoDir } = options;
	const syncConfig = await loadSyncConfig(syncRepoDir);

	// Check remote and fetch if available
	verboseLog(options, "Checking remote configuration...");
	const remoteConfigured = await hasRemote(syncRepoDir);
	let gitStatus: {
		ahead: number;
		behind: number;
		current: string | null;
		tracking: string | null;
	};

	if (remoteConfigured) {
		verboseLog(options, "Fetching from remote...");
		await fetchRemote(syncRepoDir);
		const status = await getStatus(syncRepoDir);
		gitStatus = {
			ahead: status.ahead,
			behind: status.behind,
			current: status.current,
			tracking: status.tracking,
		};
	} else {
		const status = await getStatus(syncRepoDir);
		gitStatus = {
			ahead: 0,
			behind: 0,
			current: status.current,
			tracking: null,
		};
	}

	verboseLog(options, "Detecting repo version...");
	const version = await detectRepoVersion(syncRepoDir);
	verboseLog(options, `Repo version: v${version}`);
	const allModifications: FileChange[] = [];
	let totalSynced = 0;
	let totalExcluded = 0;
	const perEnvironment: Record<
		string,
		{ localModifications: FileChange[]; syncedCount: number; excludedCount: number }
	> = {};
	const envs = options.filterEnv
		? (options.environments ?? []).filter((e) => e.id === options.filterEnv)
		: (options.environments ?? []);

	if (envs.length > 0 && version === 2) {
		// v2 multi-environment mode
		for (const env of envs) {
			verboseLog(options, `Comparing environment: ${env.id}`);
			const configDir = env.getConfigDir();
			const homeDir = options.homeDir ?? path.dirname(configDir);
			const repoSubdir = getRepoSubdir(syncRepoDir, env.id, 2);
			const allowlistFn = makeAllowlistFn(env, syncConfig);
			const envMods: FileChange[] = [];

			let localFiles: string[] = [];
			let repoFiles: string[] = [];

			// Missing dirs read as empty; other failures throw SyncError.
			localFiles = await scanIfPresent(configDir, allowlistFn);
			repoFiles = await scanIfPresent(repoSubdir, allowlistFn);

			verboseLog(
				options,
				`${env.id}: ${localFiles.length} local files, ${repoFiles.length} repo files`,
			);

			const localFileSet = new Set(localFiles);
			const repoFileSet = new Set(repoFiles);

			// Compare local vs repo
			for (const relativePath of localFiles) {
				if (!repoFileSet.has(relativePath)) {
					envMods.push({ path: relativePath, type: "added" });
					allModifications.push({ path: `${env.id}/${relativePath}`, type: "added" });
					continue;
				}
				const localContent = await fs.readFile(path.join(configDir, relativePath), "utf-8");
				const repoContent = await fs.readFile(path.join(repoSubdir, relativePath), "utf-8");
				let normalizedLocal = localContent;
				let rewriteFailed = false;
				if (needsPathRewrite(relativePath, env)) {
					try {
						normalizedLocal = rewritePathsForRepo(localContent, homeDir, relativePath);
					} catch (err) {
						if (!(err instanceof PathRewriteError)) throw err;
						rewriteFailed = true; // cannot normalize: report as modified
					}
				}
				if (rewriteFailed || normalizedLocal !== repoContent) {
					envMods.push({ path: relativePath, type: "modified" });
					allModifications.push({
						path: `${env.id}/${relativePath}`,
						type: "modified",
					});
				}
			}

			for (const repoFile of repoFiles) {
				if (!localFileSet.has(repoFile)) {
					envMods.push({ path: repoFile, type: "deleted" });
					allModifications.push({ path: `${env.id}/${repoFile}`, type: "deleted" });
				}
			}

			// Count excluded files
			const excludedCount = (await countFilesIfPresent(configDir)) - localFiles.length;

			totalSynced += localFiles.length;
			totalExcluded += excludedCount;
			perEnvironment[env.id] = {
				localModifications: envMods,
				syncedCount: localFiles.length,
				excludedCount,
			};
		}
	} else {
		// v1 flat mode or single-environment fallback
		verboseLog(options, "Using v1 flat mode");
		const { claudeDir, homeDir } = resolveLegacyPaths(options);

		verboseLog(options, `Scanning local: ${claudeDir}`);
		const localFiles = await scanDirectory(claudeDir, makeDefaultAllowlistFn(syncConfig));
		verboseLog(options, `Scanning repo: ${syncRepoDir}`);
		const repoFiles = await scanDirectory(syncRepoDir, makeDefaultAllowlistFn(syncConfig));
		verboseLog(options, `${localFiles.length} local files, ${repoFiles.length} repo files`);

		const localFileSet = new Set(localFiles);
		const repoFileSet = new Set(repoFiles);

		for (const relativePath of localFiles) {
			if (!repoFileSet.has(relativePath)) {
				allModifications.push({ path: relativePath, type: "added" });
				continue;
			}
			const localContent = await fs.readFile(path.join(claudeDir, relativePath), "utf-8");
			const repoContent = await fs.readFile(path.join(syncRepoDir, relativePath), "utf-8");
			let normalizedLocal = localContent;
			if (path.basename(relativePath) === "settings.json") {
				normalizedLocal = rewritePathsForRepo(localContent, homeDir);
			}
			if (normalizedLocal !== repoContent) {
				allModifications.push({ path: relativePath, type: "modified" });
			}
		}

		for (const repoFile of repoFiles) {
			if (!localFileSet.has(repoFile)) {
				allModifications.push({ path: repoFile, type: "deleted" });
			}
		}

		// Count excluded files
		totalExcluded = (await countFilesIfPresent(claudeDir)) - localFiles.length;
		totalSynced = localFiles.length;
	}

	// Include shared directory files in the status report
	const sharedStatusFiles = await syncSharedDirectory(syncRepoDir);
	totalSynced += sharedStatusFiles.length;

	return {
		localModifications: allModifications,
		remoteDrift: {
			ahead: gitStatus.ahead,
			behind: gitStatus.behind,
		},
		excludedCount: totalExcluded,
		syncedCount: totalSynced,
		branch: gitStatus.current,
		tracking: gitStatus.tracking,
		isClean: allModifications.length === 0 && gitStatus.ahead === 0 && gitStatus.behind === 0,
		hasRemote: remoteConfigured,
		perEnvironment: Object.keys(perEnvironment).length > 0 ? perEnvironment : undefined,
	};
}
