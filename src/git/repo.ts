import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	FetchResult,
	PullResult,
	PushResult,
	RemoteWithRefs,
	SimpleGit,
	StatusResult,
} from "simple-git";
import { gitClient } from "./client.js";

/**
 * Initializes a new git repository at the specified path.
 * Sets the default branch to "main" for consistency across platforms.
 *
 * @param repoPath - Absolute path to the directory where the repo will be initialized
 * @throws Error if the directory does not exist
 */
export async function initRepo(repoPath: string): Promise<void> {
	// Verify directory exists
	try {
		await fs.access(repoPath);
	} catch {
		throw new Error(`Directory does not exist: ${repoPath}`);
	}

	// Kept despite init.defaultBranch: that config is per machine (many default to "master").
	await gitClient(repoPath).init(["--initial-branch=main"]);
}

/**
 * Checks whether a directory is a git repository.
 *
 * @param dirPath - Absolute path to the directory to check
 * @returns true if the directory is a git repo, false otherwise
 */
export async function isGitRepo(dirPath: string): Promise<boolean> {
	try {
		return await gitClient(dirPath).checkIsRepo();
	} catch {
		return false;
	}
}

/**
 * Stages specified files in the git repository.
 * Always uses explicit file paths -- never `git add .`.
 *
 * @param repoPath - Absolute path to the git repository
 * @param files - Array of relative file paths to stage
 */
export async function addFiles(repoPath: string, files: string[]): Promise<void> {
	// ponytail: batch to stay under the Windows ~32K command-line limit (ENAMETOOLONG with many skills)
	const git = gitClient(repoPath);
	for (let i = 0; i < files.length; i += 100) {
		await git.add(files.slice(i, i + 100));
	}
}

/**
 * Creates a commit with the specified message.
 *
 * @param repoPath - Absolute path to the git repository
 * @param message - Commit message
 */
export async function commitFiles(repoPath: string, message: string): Promise<void> {
	await gitClient(repoPath).commit(message);
}

/**
 * Writes a .gitattributes file enforcing LF line endings.
 *
 * @param repoPath - Absolute path to the directory where .gitattributes will be created
 */
export async function writeGitattributes(repoPath: string): Promise<void> {
	const content = [
		"* text=auto eol=lf",
		"*.json text eol=lf",
		"*.md text eol=lf",
		"*.js text eol=lf",
		"*.sh text eol=lf",
		"",
	].join("\n");

	await fs.writeFile(path.join(repoPath, ".gitattributes"), content);
}

/**
 * Pushes committed changes to a remote repository.
 *
 * @param repoPath - Absolute path to the git repository
 * @param remote - Remote name (defaults to "origin")
 * @param branch - Branch name (defaults to "main")
 * @returns PushResult with push details
 */
export async function pushToRemote(
	repoPath: string,
	remote = "origin",
	branch = "main",
): Promise<PushResult> {
	return gitClient(repoPath).push(remote, branch, ["--set-upstream"]);
}

/**
 * Pulls changes from a remote repository.
 *
 * @param repoPath - Absolute path to the git repository
 * @param remote - Remote name (defaults to "origin")
 * @param branch - Branch name (defaults to "main")
 * @returns PullResult with pull details
 */
export async function pullFromRemote(
	repoPath: string,
	remote = "origin",
	branch = "main",
): Promise<PullResult> {
	return gitClient(repoPath).pull(remote, branch);
}

/**
 * Fetches from a remote without merging.
 *
 * @param repoPath - Absolute path to the git repository
 * @param remote - Remote name (defaults to "origin")
 * @returns FetchResult with fetch details
 */
export async function fetchRemote(repoPath: string, remote = "origin"): Promise<FetchResult> {
	return gitClient(repoPath).fetch(remote);
}

/** Outcome of {@link fetchAndRebase}. */
export type RebaseOutcome =
	| { kind: "up-to-date"; head: string }
	| { kind: "fast-forward" | "rebased"; from: string; to: string }
	| { kind: "conflict"; files: string[]; head: string };

/**
 * Fetches `remote/branch` and rebases the current branch onto it.
 * On a rebase conflict the rebase is aborted so HEAD and the work tree
 * are exactly as they were before the call.
 *
 * @param repoPath - Absolute path to the git repository
 * @param remote - Remote name (defaults to "origin")
 * @param branch - Remote branch name (defaults to "main")
 * @returns A typed outcome; fetch and other non-conflict failures throw
 */
export async function fetchAndRebase(
	repoPath: string,
	remote = "origin",
	branch = "main",
): Promise<RebaseOutcome> {
	const git = gitClient(repoPath);
	if (await rebaseInProgress(git)) {
		throw new Error(`A rebase is already in progress in ${repoPath}; resolve or abort it first`);
	}
	const before = (await git.revparse(["HEAD"])).trim();
	await git.fetch(remote, branch);
	const upstream = `${remote}/${branch}`;

	if (await isAncestor(git, upstream, "HEAD")) {
		return { kind: "up-to-date", head: before };
	}
	const fastForward = await isAncestor(git, "HEAD", upstream);

	try {
		await git.rebase([upstream]);
	} catch (error) {
		const files = (await git.raw(["diff", "--name-only", "--diff-filter=U"]))
			.split("\n")
			.filter((f) => f.length > 0);
		if (files.length === 0) {
			await abortRebaseQuietly(git);
			throw error;
		}
		await git.rebase(["--abort"]);
		return { kind: "conflict", files, head: before };
	}

	const to = (await git.revparse(["HEAD"])).trim();
	return { kind: fastForward ? "fast-forward" : "rebased", from: before, to };
}

/** True when `ancestor` is reachable from `descendant` (simple-git swallows merge-base's exit 1). */
async function isAncestor(git: SimpleGit, ancestor: string, descendant: string): Promise<boolean> {
	const ahead = await git.raw(["rev-list", "--count", `${descendant}..${ancestor}`]);
	return Number.parseInt(ahead.trim(), 10) === 0;
}

async function rebaseInProgress(git: SimpleGit): Promise<boolean> {
	for (const dir of ["rebase-merge", "rebase-apply"]) {
		const p = (await git.raw(["rev-parse", "--git-path", dir])).trim();
		const abs = path.resolve(await git.revparse(["--show-toplevel"]), p);
		try {
			await fs.access(abs);
			return true;
		} catch {
			// not present
		}
	}
	return false;
}

async function abortRebaseQuietly(git: SimpleGit): Promise<void> {
	try {
		await git.rebase(["--abort"]);
	} catch {
		// no rebase in progress
	}
}

/**
 * Gets the current git status of the repository.
 *
 * @param repoPath - Absolute path to the git repository
 * @returns StatusResult with ahead, behind, modified, isClean, etc.
 */
export async function getStatus(repoPath: string): Promise<StatusResult> {
	return gitClient(repoPath).status();
}

/**
 * Adds a named remote to the git repository.
 *
 * @param repoPath - Absolute path to the git repository
 * @param name - Name for the remote (e.g., "origin")
 * @param url - URL or path for the remote
 */
export async function addRemote(repoPath: string, name: string, url: string): Promise<void> {
	await gitClient(repoPath).addRemote(name, url);
}

/**
 * Returns the list of configured remotes with their refs.
 *
 * @param repoPath - Absolute path to the git repository
 * @returns Array of remote objects with name and refs
 */
export async function getRemotes(repoPath: string): Promise<RemoteWithRefs[]> {
	return gitClient(repoPath).getRemotes(true);
}

/**
 * Checks whether any remote is configured.
 *
 * @param repoPath - Absolute path to the git repository
 * @returns true if at least one remote is configured
 */
export async function hasRemote(repoPath: string): Promise<boolean> {
	const remotes = await getRemotes(repoPath);
	return remotes.length > 0;
}

/** Commit the clone is at, or "" when it has none. */
export async function headCommit(repoPath: string): Promise<string> {
	return gitClient(repoPath)
		.revparse(["--verify", "-q", "HEAD"])
		.then((out) => out.trim())
		.catch(() => "");
}

/** Contents of the files under `dir` at `commit`, keyed by path relative to `dir`. */
export async function readTreeAt(
	repoPath: string,
	commit: string,
	dir: string,
): Promise<Map<string, string>> {
	const git = gitClient(repoPath);
	const names = await git.raw(["ls-tree", "-r", "-z", "--name-only", commit, "--", `${dir}/`]);
	const contents = new Map<string, string>();
	for (const name of names.split("\0").filter((n) => n !== "")) {
		contents.set(name.slice(dir.length + 1), await git.raw(["show", `${commit}:${name}`]));
	}
	return contents;
}
