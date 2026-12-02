import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { simpleGit } from "simple-git";
import { z } from "zod";
import { ensureStateDir, getStateDir } from "../platform/paths.js";

const JournalSchema = z.object({
	op: z.enum(["pull", "push"]),
	startedAt: z.string(),
	preHead: z.string().min(1),
	backupDir: z.string().optional(),
	phase: z.enum(["fetched", "rebased", "applying", "done"]),
});

export type JournalPhase = z.infer<typeof JournalSchema>["phase"];
export type SyncJournal = z.infer<typeof JournalSchema>;

/** Why recovery left git state alone instead of resetting to `preHead`. */
export type RecoverySkipReason =
	| "unpushed-commits"
	| "dirty-worktree"
	| "unknown-pre-head"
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
	/** Where an unparseable journal was moved for inspection. */
	corruptPath?: string;
}

/** Path of the journal. Machine-local state dir: never inside the synced repo. */
export function getJournalPath(): string {
	return path.join(getStateDir(), "journal.json");
}

/** Writes `contents` to `target` atomically: temp file in the same dir, fsync, rename. */
async function writeAtomic(target: string, contents: string): Promise<void> {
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
	} catch (error) {
		await fs.rm(tmp, { force: true });
		throw error;
	}
}

/** Starts a journal for an operation, replacing any previous one. */
export async function beginJournal(journal: SyncJournal): Promise<void> {
	await writeAtomic(getJournalPath(), `${JSON.stringify(JournalSchema.parse(journal), null, 2)}\n`);
}

/** Moves the active journal to a new phase. Throws when no journal exists. */
export async function advanceJournal(phase: JournalPhase): Promise<void> {
	const current = await readJournal();
	if (current === null) throw new Error("No journal to advance: beginJournal was not called");
	await beginJournal({ ...current, phase });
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
	const top = (await git.revparse(["--show-toplevel"])).trim();
	const rel = (await git.raw(["rev-parse", "--git-path", name])).trim();
	try {
		await fs.access(path.resolve(top, rel));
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

async function commitExists(git: Git, sha: string): Promise<boolean> {
	try {
		await git.raw(["cat-file", "-e", `${sha}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

async function hasUpstream(git: Git): Promise<boolean> {
	try {
		await git.raw(["rev-parse", "--verify", "--quiet", "@{upstream}"]);
		return true;
	} catch {
		return false;
	}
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
): Promise<{ reason: RecoverySkipReason; commits?: string[] } | null> {
	if (journal.op === "push") return { reason: "push-operation" };
	if (!(await commitExists(git, journal.preHead))) return { reason: "unknown-pre-head" };
	const commits = await unpushedCommits(git, journal.preHead);
	if (commits.length > 0) return { reason: "unpushed-commits", commits };
	if (!(await git.status()).isClean()) return { reason: "dirty-worktree" };
	return null;
}

async function quarantineCorrupt(): Promise<string> {
	const corruptPath = `${getJournalPath()}.corrupt`;
	await fs.rename(getJournalPath(), corruptPath);
	return corruptPath;
}

/**
 * Recovers a sync run that was interrupted (journal still present).
 * Aborts an in-progress rebase/merge, then resets HEAD to the journal's
 * `preHead` only when that cannot lose unpushed local commits or uncommitted
 * changes. The journal is cleared once git state has been handled.
 *
 * A corrupt journal is moved to `journal.json.corrupt` and reported; git is
 * left untouched. Returns null when there is nothing to recover.
 */
export async function recoverIfInterrupted(repoDir: string): Promise<RecoveryReport | null> {
	let journal: SyncJournal | null;
	try {
		journal = await readJournal();
	} catch {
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
	};
}
