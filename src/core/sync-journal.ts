import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { simpleGit } from "simple-git";
import { z } from "zod";
import { ensureStateDir, getStateDir } from "../platform/paths.js";

const JournalSchema = z.object({
	op: z.enum(["pull", "push"]),
	startedAt: z.string(),
	preHead: z
		.string()
		.regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "preHead must be a full hex object id"),
	backupDir: z.string().optional(),
	/** Branch checked out when the operation began; absent in older journals or on detached HEAD. */
	branch: z.string().optional(),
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
	/** Branch the journal began on (set with `branch-mismatch`). */
	journalBranch?: string;
	/** Branch checked out at recovery; empty when detached (set with `branch-mismatch`). */
	currentBranch?: string;
	/** Where an unparseable journal was moved for inspection. */
	corruptPath?: string;
}

/** Path of the journal. Machine-local state dir: never inside the synced repo. */
export function getJournalPath(): string {
	return path.join(getStateDir(), "journal.json");
}

/** Best-effort fsync of `target`'s directory; platforms that cannot open a dir (Windows) skip it. */
async function syncParentDir(target: string): Promise<void> {
	let dir: fs.FileHandle;
	try {
		dir = await fs.open(path.dirname(target), "r");
	} catch (error) {
		if (IGNORED_DIR_SYNC_ERRORS.has((error as NodeJS.ErrnoException).code ?? "")) return;
		throw error;
	}
	try {
		await dir.sync();
	} catch (error) {
		if (!IGNORED_DIR_SYNC_ERRORS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
	} finally {
		await dir.close();
	}
}

const IGNORED_DIR_SYNC_ERRORS: ReadonlySet<string> = new Set([
	"EISDIR",
	"EPERM",
	"EINVAL",
	"EACCES",
]);

/**
 * Writes `contents` to `target` atomically: temp file in the same dir, fsync, rename,
 * then a best-effort fsync of the parent directory so the rename survives a crash.
 *
 * Lock ownership: this does no locking. Journal functions (`beginJournal`,
 * `advanceJournal`, `clearJournal`, `recoverIfInterrupted`) are not safe to run
 * concurrently; the caller must hold the sync lock for the whole operation.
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
 * Starts a journal for an operation. When `repoDir` is given and the journal has no
 * `branch`, the repo's current branch is recorded so recovery can refuse to reset a
 * different branch. The caller must hold the sync lock (see `writeAtomic`). Throws when an unfinished journal exists:
 * overwriting it would lose the original `preHead`, so the caller must run
 * `recoverIfInterrupted` first. A completed ("done") journal is replaced.
 */
export async function beginJournal(journal: SyncJournal, repoDir?: string): Promise<void> {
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
		journal.branch ??
		(repoDir === undefined
			? ""
			: (await simpleGit(repoDir).raw(["branch", "--show-current"])).trim());
	await writeJournal(branch === "" ? journal : { ...journal, branch });
}

/** Moves the active journal to a new phase. Throws when no journal exists. */
export async function advanceJournal(phase: JournalPhase): Promise<void> {
	const current = await readJournal();
	if (current === null) throw new Error("No journal to advance: beginJournal was not called");
	await writeJournal({ ...current, phase });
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
		const current = (await git.raw(["branch", "--show-current"])).trim();
		if (current !== journal.branch) return { reason: "branch-mismatch", current };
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
