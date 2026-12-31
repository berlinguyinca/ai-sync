import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { simpleGit } from "simple-git";
import { z } from "zod";
import { ensureStateDir, getStateDir } from "../platform/paths.js";

/**
 * Crash-recovery journal for pull/push runs.
 *
 * Lock ownership: nothing in this module takes a lock. `beginJournal`, `advanceJournal`,
 * `clearJournal`, `recoverIfInterrupted` and `writeAtomic` are not safe to run concurrently;
 * the caller must hold the sync lock for the whole operation.
 *
 * Branch guard: the journal records the branch checked out at begin (`null` for detached
 * HEAD). Recovery resets only when the current branch matches (detached matches only
 * detached). Journals with no `branch` field keep the old behavior: no branch check.
 * Detecting the branch uses `git branch --show-current`, which needs git >= 2.22.
 */

const JournalSchema = z.object({
	op: z.enum(["pull", "push"]),
	startedAt: z.string(),
	preHead: z
		.string()
		.regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "preHead must be a full hex object id"),
	backupDir: z.string().optional(),
	/**
	 * Branch checked out when the operation began. `null` means HEAD was detached.
	 * Absent in journals written before this field existed (recovery then skips the branch guard).
	 */
	branch: z.string().nullable().optional(),
	phase: z.enum(["fetched", "rebased", "applying", "done"]),
});

export type JournalPhase = z.infer<typeof JournalSchema>["phase"];
export type SyncJournal = z.infer<typeof JournalSchema>;

/** Why recovery left git state alone instead of resetting to `preHead`. */
export type RecoverySkipReason =
	| "unpushed-commits"
	| "dirty-worktree"
	| "unknown-pre-head"
	| "branch-mismatch"
	| "push-operation"
	| "corrupt-journal";

export interface RecoveryReport {
	/** False only when the journal was unusable and nothing was recovered. */
	recovered: boolean;
	op?: SyncJournal["op"];
	phase?: JournalPhase;
	backupDir?: string;
	abortedRebase: boolean;
	abortedMerge: boolean;
	/** True when HEAD was reset to the journal's `preHead`. */
	reset: boolean;
	skipped?: RecoverySkipReason;
	/** Unpushed commits that blocked the reset. */
	unpushedCommits?: string[];
	/** Branch the journal began on; null if detached (set with `branch-mismatch`). */
	journalBranch?: string | null;
	/** Branch checked out at recovery; empty when detached (set with `branch-mismatch`). */
	currentBranch?: string;
	/** Where an unparseable journal was moved for inspection. */
	corruptPath?: string;
}

/** Path of the journal. Machine-local state dir: never inside the synced repo. */
export function getJournalPath(): string {
	return path.join(getStateDir(), "journal.json");
}

/** Errno codes meaning the platform cannot open or fsync a directory (e.g. Windows). */
const IGNORED_DIR_SYNC_ERRORS: ReadonlySet<string> = new Set(["EISDIR", "EPERM", "EINVAL"]);

function isIgnoredDirSyncError(error: unknown): boolean {
	return IGNORED_DIR_SYNC_ERRORS.has((error as NodeJS.ErrnoException).code ?? "");
}

/**
 * Best-effort fsync of `target`'s directory. Errors in IGNORED_DIR_SYNC_ERRORS are
 * swallowed; any other failure propagates, even though the rename already succeeded.
 */
async function syncParentDir(target: string): Promise<void> {
	let dir: fs.FileHandle;
	try {
		dir = await fs.open(path.dirname(target), "r");
	} catch (error) {
		if (isIgnoredDirSyncError(error)) return;
		throw error;
	}
	try {
		await dir.sync();
	} catch (error) {
		if (!isIgnoredDirSyncError(error)) throw error;
	} finally {
		// A close failure must not mask an error thrown from sync above.
		await dir.close().catch(() => undefined);
	}
}

/**
 * Writes `contents` to `target` atomically: temp file in the same dir, fsync, rename,
 * then a best-effort fsync of the parent directory so the rename survives a crash.
 *
 * Lock ownership: see the module header; the caller must hold the sync lock.
 * Note: if the directory fsync fails with a non-ignored error after the rename, this
 * throws although `target` was already replaced (the new content is in place).
 *
 * @internal exported for tests.
 */
export async function writeAtomic(target: string, contents: string): Promise<void> {
	ensureStateDir();
	const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		const handle = await fs.open(tmp, "wx", 0o600);
		try {
			await handle.writeFile(contents);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.rename(tmp, target);
		await syncParentDir(target);
	} catch (error) {
		await fs.rm(tmp, { force: true });
		throw error;
	}
}

async function writeJournal(journal: SyncJournal): Promise<void> {
	await writeAtomic(getJournalPath(), `${JSON.stringify(JournalSchema.parse(journal), null, 2)}\n`);
}

/**
 * Starts a journal for an operation, recording `repoDir`'s current branch (`null` when
 * detached) so recovery can refuse to reset a different branch. A caller-supplied
 * `journal.branch` (including null) wins over the live branch. Requires the sync lock
 * (see module header). Throws when an unfinished journal exists:
 * overwriting it would lose the original `preHead`, so the caller must run
 * `recoverIfInterrupted` first. A completed ("done") journal is replaced.
 */
export async function beginJournal(journal: SyncJournal, repoDir: string): Promise<void> {
	let existing: SyncJournal | null;
	try {
		existing = await readJournal();
	} catch (error) {
		if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
		throw new Error(
			`An invalid sync journal exists at ${getJournalPath()} (${error.name}); run recoverIfInterrupted before starting a new operation`,
		);
	}
	if (existing !== null && existing.phase !== "done") {
		throw new Error(
			`An unfinished sync journal exists (op=${existing.op}, phase=${existing.phase}); run recoverIfInterrupted before starting a new operation`,
		);
	}
	const branch =
		journal.branch !== undefined ? journal.branch : await currentBranch(simpleGit(repoDir));
	await writeJournal({ ...journal, branch });
}

/** Current branch name; null when HEAD is detached. Needs git >= 2.22. */
async function currentBranch(git: Git): Promise<string | null> {
	const name = (await git.raw(["branch", "--show-current"])).trim();
	return name === "" ? null : name;
}

/**
 * Moves the active journal to a new phase, recording `backupDir` when given. Throws when no
 * journal exists.
 */
export async function advanceJournal(phase: JournalPhase, backupDir?: string): Promise<void> {
	const current = await readJournal();
	if (current === null) throw new Error("No journal to advance: beginJournal was not called");
	await writeJournal({ ...current, phase, ...(backupDir === undefined ? {} : { backupDir }) });
}

/**
 * Undoes the git part of a pull that is still running, before it wrote any local file: moves
 * the branch from `rebasedHead` back to the journal's `preHead` and clears the journal.
 *
 * Unlike `recoverIfInterrupted`, this knows that HEAD is what this very run produced, so the
 * commits it drops are only remote ones and rebased copies of commits in `preHead`. It is
 * therefore not blocked by untracked files, and `--keep` preserves uncommitted edits. Throws,
 * leaving the journal in place, when HEAD or the branch moved or git refuses the reset.
 */
export async function rollBackPull(repoDir: string, rebasedHead: string): Promise<void> {
	const journal = await readJournal();
	if (journal === null || journal.op !== "pull") throw new Error("No pull to roll back");
	const git = simpleGit(repoDir);
	const branch = await currentBranch(git);
	const head = (await git.revparse(["HEAD"])).trim();
	if (head !== rebasedHead || (journal.branch !== undefined && branch !== journal.branch)) {
		throw new Error("The sync repo changed while the pull was running");
	}
	await git.raw(["reset", "--keep", journal.preHead]);
	await clearJournal();
}

/** Removes the journal; a missing journal is not an error. */
export async function clearJournal(): Promise<void> {
	await fs.rm(getJournalPath(), { force: true });
}

/** Reads the journal; null when absent. Throws on unparseable or invalid content. */
export async function readJournal(): Promise<SyncJournal | null> {
	let raw: string;
	try {
		raw = await fs.readFile(getJournalPath(), "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	return JournalSchema.parse(JSON.parse(raw));
}

type Git = ReturnType<typeof simpleGit>;

async function gitPathExists(git: Git, name: string): Promise<boolean> {
	const abs = (await git.raw(["rev-parse", "--path-format=absolute", "--git-path", name])).trim();
	try {
		await fs.access(abs);
		return true;
	} catch {
		return false;
	}
}

async function abortInProgress(git: Git): Promise<{ rebase: boolean; merge: boolean }> {
	const rebase =
		(await gitPathExists(git, "rebase-merge")) || (await gitPathExists(git, "rebase-apply"));
	if (rebase) await git.rebase(["--abort"]);
	const merge = await gitPathExists(git, "MERGE_HEAD");
	if (merge) await git.merge(["--abort"]);
	return { rebase, merge };
}

/**
 * True when `rev` resolves to an object. simple-git resolves (does not throw) when git
 * exits non-zero with empty stderr, which `--verify --quiet` does on a miss; so success
 * is judged by the printed object id, never by the absence of an exception.
 */
async function resolves(git: Git, rev: string): Promise<boolean> {
	try {
		return (await git.raw(["rev-parse", "--verify", "--quiet", rev])).trim().length > 0;
	} catch {
		return false;
	}
}

function commitExists(git: Git, sha: string): Promise<boolean> {
	return resolves(git, `${sha}^{commit}`);
}

function hasUpstream(git: Git): Promise<boolean> {
	return resolves(git, "@{upstream}");
}

/**
 * Commits reachable from HEAD that exist nowhere else: not in `preHead`'s
 * history (patch-equivalent rewrites by a rebase do not count) and not on the
 * upstream. Resetting to `preHead` would lose these.
 */
async function unpushedCommits(git: Git, preHead: string): Promise<string[]> {
	const args = ["rev-list", "--cherry-pick", "--right-only", `${preHead}...HEAD`];
	if (await hasUpstream(git)) args.push("--not", "@{upstream}");
	return (await git.raw(args)).split("\n").filter((l) => l.length > 0);
}

/** Decides whether HEAD may be reset to `preHead`; returns the reason it may not. */
async function resetBlocker(
	git: Git,
	journal: SyncJournal,
): Promise<{ reason: RecoverySkipReason; commits?: string[]; current?: string } | null> {
	if (journal.op === "push") return { reason: "push-operation" };
	if (journal.branch !== undefined) {
		const current = await currentBranch(git);
		if (current !== journal.branch) return { reason: "branch-mismatch", current: current ?? "" };
	}
	if (!(await commitExists(git, journal.preHead))) return { reason: "unknown-pre-head" };
	const commits = await unpushedCommits(git, journal.preHead);
	if (commits.length > 0) return { reason: "unpushed-commits", commits };
	if (!(await git.status()).isClean()) return { reason: "dirty-worktree" };
	return null;
}

async function pathExists(p: string): Promise<boolean> {
	try {
		await fs.lstat(p);
		return true;
	} catch {
		return false;
	}
}

async function quarantineCorrupt(): Promise<string> {
	const base = `${getJournalPath()}.corrupt`;
	let corruptPath = base;
	if (await pathExists(base)) {
		corruptPath = `${base}.${Date.now()}-${randomBytes(3).toString("hex")}`;
	}
	await fs.rename(getJournalPath(), corruptPath);
	return corruptPath;
}

/**
 * Recovers a sync run that was interrupted (journal still present).
 * Aborts an in-progress rebase/merge, then resets HEAD to the journal's
 * `preHead` only when that cannot lose unpushed local commits or uncommitted
 * changes, and only while still on the branch the journal began on. The caller
 * must hold the sync lock. The journal is cleared once git state has been handled.
 *
 * A corrupt journal is moved to `journal.json.corrupt` and reported; git is
 * left untouched. Returns null when there is nothing to recover.
 */
export async function recoverIfInterrupted(repoDir: string): Promise<RecoveryReport | null> {
	let journal: SyncJournal | null;
	try {
		journal = await readJournal();
	} catch (error) {
		// Only unparseable or invalid content is corrupt; I/O errors (EACCES, EIO) propagate.
		if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
		const corruptPath = await quarantineCorrupt();
		return {
			recovered: false,
			abortedRebase: false,
			abortedMerge: false,
			reset: false,
			skipped: "corrupt-journal",
			corruptPath,
		};
	}
	if (journal === null) return null;
	if (journal.phase === "done") {
		await clearJournal();
		return null;
	}

	const git = simpleGit(repoDir);
	const aborted = await abortInProgress(git);
	const blocker = await resetBlocker(git, journal);
	if (blocker === null) await git.reset(["--hard", journal.preHead]);
	await clearJournal();

	return {
		recovered: true,
		op: journal.op,
		phase: journal.phase,
		backupDir: journal.backupDir,
		abortedRebase: aborted.rebase,
		abortedMerge: aborted.merge,
		reset: blocker === null,
		skipped: blocker?.reason,
		unpushedCommits: blocker?.commits,
		...(blocker?.reason === "branch-mismatch"
			? { journalBranch: journal.branch, currentBranch: blocker.current }
			: {}),
	};
}
