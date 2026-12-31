import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gitClient } from "../git/client.js";
import { errCode, SyncError } from "./errors.js";
import { advanceJournal, rollBackPull } from "./sync-journal.js";

/** One config directory a pull may change. */
export interface PullBackupSource {
	/** Name used in error messages, e.g. the environment id. */
	label: string;
	dir: string;
	/** Directory inside the timestamped backup; "" puts the files at its top level. */
	subdir: string;
	/** Relative paths of the files to back up. */
	listFiles: () => Promise<string[]>;
}

/** The pre-pull backup failed. Always aborts the whole pull, never just one environment. */
export class PullBackupError extends SyncError {}

function backupFailure(label: string, err: unknown): PullBackupError {
	return new PullBackupError(`pull: backup of ${label} failed (${errCode(err)})`, { cause: err });
}

/**
 * Checks that `baseDir` can hold a backup and that every existing config file can be read,
 * without creating or copying anything. Runs before any git operation, so a config that
 * cannot be backed up stops the pull while the sync repo is still untouched.
 */
export async function assertBackupPossible(
	baseDir: string,
	sources: PullBackupSource[],
): Promise<void> {
	await assertWritableDir(baseDir);
	for (const source of sources) {
		try {
			for (const file of await source.listFiles()) {
				await fs.access(path.join(source.dir, file), fs.constants.R_OK);
			}
		} catch (err) {
			throw err instanceof SyncError ? err : backupFailure(source.label, err);
		}
	}
}

/** Checks `dir`, or its nearest existing parent when it does not exist yet. */
async function assertWritableDir(dir: string): Promise<void> {
	try {
		// The trailing separator makes a plain file fail with ENOTDIR.
		await fs.access(`${dir}${path.sep}`, fs.constants.W_OK | fs.constants.X_OK);
	} catch (err) {
		const parent = path.dirname(dir);
		if (errCode(err) === "ENOENT" && parent !== dir) return assertWritableDir(parent);
		throw new PullBackupError(
			`pull: backup of local config failed: cannot write to ${dir} (${errCode(err)})`,
			{ cause: err },
		);
	}
}

/**
 * Backs up all config directories the first time `ensure` is called and does nothing after
 * that. Call `ensure` right before every local write or delete: a pull that changes no local
 * file then leaves no backup behind.
 */
export class PullBackup {
	/** Path of the backup; "" until one was taken. */
	dir = "";
	private taken = false;

	constructor(
		private readonly syncRepoDir: string,
		private readonly baseDir: string,
		private readonly sources: PullBackupSource[],
	) {}

	async ensure(): Promise<void> {
		if (this.taken) return;
		const target = path.join(this.baseDir, new Date().toISOString().replace(/[:.]/g, "-"));
		const rebasedHead = (await gitClient(this.syncRepoDir).revparse(["HEAD"])).trim();
		try {
			if (await this.copyTo(target)) {
				// Recorded before the first write, so a crash report can name the backup.
				await advanceJournal("applying", target);
				this.dir = target;
			}
			this.taken = true;
		} catch (err) {
			await fs.rm(target, { recursive: true, force: true }).catch(() => undefined);
			const failure = err instanceof PullBackupError ? err : backupFailure("local config", err);
			// The repo already holds the remote state but no local file was written. Put it back,
			// or the next pull would take the unapplied update for a local edit and skip it.
			try {
				await rollBackPull(this.syncRepoDir, rebasedHead);
			} catch {
				throw new PullBackupError(
					`${failure.message}. The sync repo at ${this.syncRepoDir} could not be put back: it holds remote changes that were not applied to your local files. Fix the cause, then check with "ai-sync status"; "ai-sync pull --force" applies them but overwrites local edits`,
					{ cause: err },
				);
			}
			throw failure;
		}
	}

	/** Copies every source; false when there was no file to copy. */
	private async copyTo(target: string): Promise<boolean> {
		let copied = false;
		for (const source of this.sources) {
			try {
				for (const file of await source.listFiles()) {
					const dest = path.join(target, source.subdir, file);
					await this.makeDir(path.dirname(dest));
					await fs.copyFile(path.join(source.dir, file), dest);
					copied = true;
				}
			} catch (err) {
				throw err instanceof PullBackupError ? err : backupFailure(source.label, err);
			}
		}
		return copied;
	}

	private async makeDir(dir: string): Promise<void> {
		try {
			await fs.mkdir(dir, { recursive: true });
		} catch (err) {
			throw new PullBackupError(
				`pull: backup of local config failed: cannot create ${dir} (${errCode(err)})`,
				{ cause: err },
			);
		}
	}
}
