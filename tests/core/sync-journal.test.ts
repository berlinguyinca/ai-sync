import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	advanceJournal,
	beginJournal,
	clearJournal,
	getJournalPath,
	readJournal,
	recoverIfInterrupted,
	type SyncJournal,
	writeAtomic,
} from "../../src/core/sync-journal.js";
import { getStateDir } from "../../src/platform/paths.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, { cwd });
	return stdout.trim();
}

async function commitFile(cwd: string, file: string, content: string, msg: string): Promise<void> {
	await fs.writeFile(path.join(cwd, file), content);
	await git(cwd, "add", file);
	await git(cwd, "commit", "-m", msg);
}

async function exists(p: string): Promise<boolean> {
	try {
		await fs.access(p);
		return true;
	} catch {
		return false;
	}
}

function journal(preHead: string, over: Partial<SyncJournal> = {}): SyncJournal {
	return { op: "pull", startedAt: new Date().toISOString(), preHead, phase: "fetched", ...over };
}

/** Pushes a conflicting change to README.md from a second clone. */
async function pushConflictingUpstream(fx: SyncFixture): Promise<void> {
	const other = path.join(path.dirname(fx.repoDir), "other");
	await git(path.dirname(fx.repoDir), "clone", fx.remoteDir, other);
	await commitFile(other, "README.md", "remote change\n", "remote edit");
	await git(other, "push", "origin", "main");
}

describe("sync journal", () => {
	let fx: SyncFixture;
	let stateRoot: string;
	let prevState: string | undefined;

	beforeEach(async () => {
		stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-journal-state-"));
		prevState = process.env.XDG_STATE_HOME;
		process.env.XDG_STATE_HOME = path.join(stateRoot, "state");
		fx = await createSyncFixture();
	});

	afterEach(async () => {
		await clearJournal();
		await fs.chmod(getJournalPath(), 0o600).catch(() => undefined);
		await clearJournal();
		const dir = path.dirname(getJournalPath());
		for (const entry of await fs.readdir(dir).catch(() => [] as string[])) {
			if (entry.startsWith("journal.json.corrupt")) await fs.rm(path.join(dir, entry));
		}
		await fx.cleanup();
		if (prevState === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = prevState;
		await fs.rm(stateRoot, { recursive: true, force: true });
	});

	it("uses the isolated state dir, not the real home", () => {
		expect(getJournalPath().startsWith(stateRoot)).toBe(true);
	});

	describe("journal file", () => {
		it("lives in the state dir and round-trips begin/advance/clear", async () => {
			const head = await git(fx.repoDir, "rev-parse", "HEAD");
			expect(getJournalPath()).toBe(path.join(getStateDir(), "journal.json"));
			await beginJournal(journal(head, { backupDir: "/b" }), fx.repoDir);
			expect(await readJournal()).toMatchObject({
				preHead: head,
				phase: "fetched",
				backupDir: "/b",
			});
			await advanceJournal("rebased");
			expect((await readJournal())?.phase).toBe("rebased");
			await clearJournal();
			expect(await readJournal()).toBeNull();
			await clearJournal();
		});

		it("writes via temp file + rename and leaves no partial file", async () => {
			await beginJournal(journal("a".repeat(40)), fx.repoDir);
			await advanceJournal("applying");
			const entries = await fs.readdir(path.dirname(getJournalPath()));
			expect(entries.filter((e) => e.includes("journal"))).toEqual(["journal.json"]);
		});

		it("writeAtomic succeeds with durable content and replaces an existing file", async () => {
			const target = path.join(path.dirname(getJournalPath()), "atomic.txt");
			await writeAtomic(target, "one");
			await writeAtomic(target, "two");
			expect(await fs.readFile(target, "utf-8")).toBe("two");
			expect((await fs.readdir(path.dirname(target))).filter((e) => e.endsWith(".tmp"))).toEqual(
				[],
			);
		});

		it("leaves no temp file and keeps the old journal when the rename fails", async () => {
			const jp = getJournalPath();
			await beginJournal(journal("a".repeat(40)), fx.repoDir);
			const before = await fs.readFile(jp, "utf-8");
			// rename of a file onto a non-empty directory fails after the temp file was written
			const blocked = path.join(path.dirname(jp), "blocked");
			await fs.mkdir(blocked);
			await fs.writeFile(path.join(blocked, "keep"), "x");
			await expect(writeAtomic(blocked, "{}")).rejects.toThrow();
			const entries = await fs.readdir(path.dirname(jp));
			expect(entries.filter((e) => e.endsWith(".tmp"))).toEqual([]);
			expect(await fs.readFile(jp, "utf-8")).toBe(before);
			await fs.rm(blocked, { recursive: true });
		});

		it("ignores stray temp files from a crashed write", async () => {
			const jp = getJournalPath();
			await fs.mkdir(path.dirname(jp), { recursive: true });
			await fs.writeFile(`${jp}.1234.tmp`, '{"op":"pu');
			expect(await readJournal()).toBeNull();
			expect(await recoverIfInterrupted(fx.repoDir)).toBeNull();
			await fs.rm(`${jp}.1234.tmp`);
		});

		it("beginJournal refuses to overwrite an unfinished journal, keeping the original preHead", async () => {
			const first = "a".repeat(40);
			await beginJournal(journal(first), fx.repoDir);
			await expect(beginJournal(journal("b".repeat(40)), fx.repoDir)).rejects.toThrow(
				/unfinished/i,
			);
			expect((await readJournal())?.preHead).toBe(first);
			await advanceJournal("applying"); // advancing the active journal still works
			expect((await readJournal())?.phase).toBe("applying");
		});

		it("beginJournal wraps a corrupt existing journal in the recovery error", async () => {
			await fs.mkdir(path.dirname(getJournalPath()), { recursive: true });
			await fs.writeFile(getJournalPath(), "{not json");
			await expect(beginJournal(journal("a".repeat(40)), fx.repoDir)).rejects.toThrow(
				/invalid sync journal.*recoverIfInterrupted/i,
			);
			await fs.writeFile(getJournalPath(), JSON.stringify({ op: "bogus" }));
			await expect(beginJournal(journal("a".repeat(40)), fx.repoDir)).rejects.toThrow(
				/invalid sync journal.*recoverIfInterrupted/i,
			);
			expect((await recoverIfInterrupted(fx.repoDir))?.skipped).toBe("corrupt-journal");
			await beginJournal(journal("a".repeat(40)), fx.repoDir);
		});

		it("beginJournal may replace a completed journal", async () => {
			await beginJournal(journal("a".repeat(40), { phase: "done" }), fx.repoDir);
			await beginJournal(journal("b".repeat(40)), fx.repoDir);
			expect((await readJournal())?.preHead).toBe("b".repeat(40));
		});

		it("rejects a preHead that is not a full hex object id", async () => {
			await expect(beginJournal(journal("main"), fx.repoDir)).rejects.toThrow();
			await expect(beginJournal(journal("abc123"), fx.repoDir)).rejects.toThrow();
			await expect(beginJournal(journal("A".repeat(40)), fx.repoDir)).rejects.toThrow();
			expect(await readJournal()).toBeNull();
			await beginJournal(journal("a".repeat(64)), fx.repoDir); // sha-256 object id
			expect((await readJournal())?.preHead).toBe("a".repeat(64));
		});

		it("quarantines a journal whose preHead is a ref name as corrupt", async () => {
			const jp = getJournalPath();
			await fs.mkdir(path.dirname(jp), { recursive: true });
			await fs.writeFile(
				jp,
				JSON.stringify({ op: "pull", startedAt: "x", preHead: "main", phase: "fetched" }),
			);
			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({ recovered: false, skipped: "corrupt-journal" });
		});

		it("advanceJournal throws when no journal exists", async () => {
			await expect(advanceJournal("done")).rejects.toThrow(/no journal/i);
		});
	});

	describe("recoverIfInterrupted", () => {
		it("returns null without a journal", async () => {
			expect(await recoverIfInterrupted(fx.repoDir)).toBeNull();
		});

		it("clears a completed journal and returns null", async () => {
			await beginJournal(
				journal(await git(fx.repoDir, "rev-parse", "HEAD"), { phase: "done" }),
				fx.repoDir,
			);
			expect(await recoverIfInterrupted(fx.repoDir)).toBeNull();
			expect(await readJournal()).toBeNull();
		});

		it("aborts a real in-progress rebase and keeps the unpushed local commit", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await pushConflictingUpstream(fx);
			await beginJournal(journal(preHead, { backupDir: "/backup/x" }), fx.repoDir);

			// a local commit conflicting with upstream, then a rebase that stops on it
			await commitFile(fx.repoDir, "README.md", "my edit\n", "conflicting local");
			await git(fx.repoDir, "fetch", "origin");
			await expect(git(fx.repoDir, "rebase", "origin/main")).rejects.toThrow();
			expect(await exists(path.join(fx.repoDir, ".git", "rebase-merge"))).toBe(true);

			const report = await recoverIfInterrupted(fx.repoDir);
			expect(await exists(path.join(fx.repoDir, ".git", "rebase-merge"))).toBe(false);
			expect(report).toMatchObject({
				recovered: true,
				abortedRebase: true,
				phase: "fetched",
				backupDir: "/backup/x",
			});
			// the conflicting local commit is unpushed work and must survive
			expect(await git(fx.repoDir, "log", "--format=%s")).toContain("conflicting local");
			expect(report?.reset).toBe(false);
			expect(report?.skipped).toBe("unpushed-commits");
			expect(await readJournal()).toBeNull();
		});

		it("resets to preHead when HEAD only moved to already-pushed upstream commits", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await pushConflictingUpstream(fx);
			await beginJournal(journal(preHead), fx.repoDir);
			await git(fx.repoDir, "fetch", "origin");
			// mid-pull HEAD moved to upstream, then an interrupted second rebase step
			await git(fx.repoDir, "merge", "--ff-only", "origin/main");
			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({ recovered: true, reset: true });
			expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(preHead);
		});

		it("records the current branch at begin and keeps it across advance", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await beginJournal(journal(preHead), fx.repoDir);
			expect((await readJournal())?.branch).toBe("main");
			await advanceJournal("rebased");
			expect((await readJournal())?.branch).toBe("main");
		});

		it("does not reset a different branch than the one the journal began on", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await pushConflictingUpstream(fx);
			await beginJournal(journal(preHead), fx.repoDir);
			await git(fx.repoDir, "fetch", "origin");
			await git(fx.repoDir, "checkout", "-b", "other", "origin/main");
			const otherHead = await git(fx.repoDir, "rev-parse", "HEAD");

			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({
				recovered: true,
				reset: false,
				skipped: "branch-mismatch",
				journalBranch: "main",
				currentBranch: "other",
			});
			expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(otherHead);
			expect(await readJournal()).toBeNull();
		});

		it("records branch null when HEAD is detached at begin", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await git(fx.repoDir, "checkout", "--detach");
			await beginJournal(journal(preHead), fx.repoDir);
			expect((await readJournal())?.branch).toBeNull();
		});

		it("resets when detached at begin and still detached at recovery", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await git(fx.repoDir, "checkout", "--detach");
			await beginJournal(journal(preHead), fx.repoDir);
			expect(await recoverIfInterrupted(fx.repoDir)).toMatchObject({ reset: true });
		});

		it("does not reset when detached at begin but on a branch at recovery", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await git(fx.repoDir, "checkout", "--detach");
			await beginJournal(journal(preHead), fx.repoDir);
			await git(fx.repoDir, "checkout", "main");
			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({
				reset: false,
				skipped: "branch-mismatch",
				currentBranch: "main",
			});
		});

		it("does not reset when on a branch at begin but detached at recovery", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await pushConflictingUpstream(fx);
			await beginJournal(journal(preHead), fx.repoDir);
			await git(fx.repoDir, "fetch", "origin");
			await git(fx.repoDir, "checkout", "--detach", "origin/main");
			const head = await git(fx.repoDir, "rev-parse", "HEAD");
			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({ reset: false, skipped: "branch-mismatch", currentBranch: "" });
			expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(head);
		});

		it("lets a caller-supplied journal.branch win over the live branch", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await beginJournal(journal(preHead, { branch: "feature" }), fx.repoDir);
			expect((await readJournal())?.branch).toBe("feature");
		});

		it("still resets when the journal has no branch field (legacy journal)", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await pushConflictingUpstream(fx);
			const legacy = JSON.stringify(journal(preHead));
			await writeAtomic(getJournalPath(), legacy);
			expect((await readJournal())?.branch).toBeUndefined();
			await git(fx.repoDir, "fetch", "origin");
			await git(fx.repoDir, "merge", "--ff-only", "origin/main");
			expect(await recoverIfInterrupted(fx.repoDir)).toMatchObject({ reset: true });
			expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(preHead);
		});

		it("resets when the journal branch matches the current branch", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await pushConflictingUpstream(fx);
			await beginJournal(journal(preHead), fx.repoDir);
			await git(fx.repoDir, "fetch", "origin");
			await git(fx.repoDir, "merge", "--ff-only", "origin/main");
			expect(await recoverIfInterrupted(fx.repoDir)).toMatchObject({ reset: true });
		});

		it("aborts a real in-progress merge", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await pushConflictingUpstream(fx);
			await beginJournal(journal(preHead), fx.repoDir);
			await commitFile(fx.repoDir, "README.md", "my edit\n", "conflicting local");
			await git(fx.repoDir, "fetch", "origin");
			await expect(git(fx.repoDir, "merge", "origin/main")).rejects.toThrow();
			expect(await exists(path.join(fx.repoDir, ".git", "MERGE_HEAD"))).toBe(true);

			const report = await recoverIfInterrupted(fx.repoDir);
			expect(await exists(path.join(fx.repoDir, ".git", "MERGE_HEAD"))).toBe(false);
			expect(report).toMatchObject({ recovered: true, abortedMerge: true });
			expect(await git(fx.repoDir, "log", "--format=%s")).toContain("conflicting local");
			expect(await git(fx.repoDir, "status", "--porcelain")).toBe("");
		});

		it("never discards unpushed local commits made after the journal began", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await beginJournal(journal(preHead, { phase: "applying" }), fx.repoDir);
			await commitFile(fx.repoDir, "mine.txt", "precious\n", "unpushed work");
			const head = await git(fx.repoDir, "rev-parse", "HEAD");

			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({ recovered: true, reset: false, skipped: "unpushed-commits" });
			expect(report?.unpushedCommits).toEqual([head]);
			expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(head);
			expect(await git(fx.repoDir, "log", "--format=%s")).toContain("unpushed work");
			expect(await readJournal()).toBeNull();
		});

		it("treats a rebased copy of a pre-existing unpushed commit as safe to reset", async () => {
			await commitFile(fx.repoDir, "mine.txt", "local\n", "old unpushed");
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await beginJournal(journal(preHead, { phase: "rebased" }), fx.repoDir);
			// upstream gains an unrelated commit, local commit gets rebased onto it
			const other = path.join(path.dirname(fx.repoDir), "other");
			await git(path.dirname(fx.repoDir), "clone", fx.remoteDir, other);
			await commitFile(other, "theirs.txt", "x\n", "remote");
			await git(other, "push", "origin", "main");
			await git(fx.repoDir, "fetch", "origin");
			await git(fx.repoDir, "rebase", "origin/main");
			expect(await git(fx.repoDir, "rev-parse", "HEAD")).not.toBe(preHead);

			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({ recovered: true, reset: true });
			expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(preHead);
			expect(await git(fx.repoDir, "log", "--format=%s")).toContain("old unpushed");
		});

		it("does not reset a dirty work tree", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await pushConflictingUpstream(fx);
			await git(fx.repoDir, "pull", "--ff-only", "origin", "main");
			await fs.writeFile(path.join(fx.repoDir, "README.md"), "uncommitted\n");
			await beginJournal(journal(preHead), fx.repoDir);

			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({ recovered: true, reset: false, skipped: "dirty-worktree" });
			expect(await fs.readFile(path.join(fx.repoDir, "README.md"), "utf-8")).toBe("uncommitted\n");
		});

		it("does not reset when preHead is not a known commit", async () => {
			const head = await git(fx.repoDir, "rev-parse", "HEAD");
			await beginJournal(journal("deadbeef".repeat(5)), fx.repoDir);
			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({ recovered: true, reset: false, skipped: "unknown-pre-head" });
			expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(head);
			expect(await readJournal()).toBeNull();
		});

		it("does not reset after an interrupted push", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await beginJournal(journal(preHead, { op: "push" }), fx.repoDir);
			await pushConflictingUpstream(fx);
			await git(fx.repoDir, "pull", "--ff-only", "origin", "main");
			const head = await git(fx.repoDir, "rev-parse", "HEAD");
			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({ recovered: true, reset: false, skipped: "push-operation" });
			expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(head);
		});

		it.each([
			["unparseable JSON", "{not json"],
			["wrong shape", JSON.stringify({ op: "pull", phase: "nope" })],
		])("reports a corrupt journal (%s) without touching git", async (_n, content) => {
			const head = await git(fx.repoDir, "rev-parse", "HEAD");
			await commitFile(fx.repoDir, "mine.txt", "keep\n", "unpushed");
			const before = await git(fx.repoDir, "rev-parse", "HEAD");
			const jp = getJournalPath();
			await fs.mkdir(path.dirname(jp), { recursive: true });
			await fs.writeFile(jp, content);

			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({ recovered: false, skipped: "corrupt-journal" });
			expect(report?.corruptPath).toBe(`${jp}.corrupt`);
			expect(await fs.readFile(`${jp}.corrupt`, "utf-8")).toBe(content);
			expect(await exists(jp)).toBe(false);
			expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(before);
			expect(before).not.toBe(head);
		});

		it("rethrows non-parse read errors without moving the journal", async () => {
			if (process.getuid?.() === 0) return; // root ignores file modes
			const jp = getJournalPath();
			await beginJournal(journal(await git(fx.repoDir, "rev-parse", "HEAD")), fx.repoDir);
			await fs.chmod(jp, 0o000);
			await expect(recoverIfInterrupted(fx.repoDir)).rejects.toMatchObject({ code: "EACCES" });
			await fs.chmod(jp, 0o600);
			expect(await exists(jp)).toBe(true);
			expect(await exists(`${jp}.corrupt`)).toBe(false);
			expect((await readJournal())?.phase).toBe("fetched");
		});

		it("does not overwrite an earlier .corrupt file", async () => {
			const jp = getJournalPath();
			await fs.mkdir(path.dirname(jp), { recursive: true });
			await fs.writeFile(`${jp}.corrupt`, "first");
			await fs.writeFile(jp, "{second");
			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report?.corruptPath).toBeDefined();
			expect(report?.corruptPath).not.toBe(`${jp}.corrupt`);
			expect(await fs.readFile(`${jp}.corrupt`, "utf-8")).toBe("first");
			expect(await fs.readFile(report?.corruptPath as string, "utf-8")).toBe("{second");
		});

		it("detects and aborts an in-progress merge when repoDir is a subdirectory", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await pushConflictingUpstream(fx);
			await beginJournal(journal(preHead), fx.repoDir);
			await commitFile(fx.repoDir, "README.md", "my edit\n", "conflicting local");
			await git(fx.repoDir, "fetch", "origin");
			await expect(git(fx.repoDir, "merge", "origin/main")).rejects.toThrow();
			const sub = path.join(fx.repoDir, "sub");
			await fs.mkdir(sub);

			const report = await recoverIfInterrupted(sub);
			expect(report).toMatchObject({ recovered: true, abortedMerge: true });
			expect(await exists(path.join(fx.repoDir, ".git", "MERGE_HEAD"))).toBe(false);
		});

		it("detects and aborts an in-progress rebase when repoDir is a subdirectory", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await pushConflictingUpstream(fx);
			await beginJournal(journal(preHead), fx.repoDir);
			await commitFile(fx.repoDir, "README.md", "my edit\n", "conflicting local");
			await git(fx.repoDir, "fetch", "origin");
			await expect(git(fx.repoDir, "rebase", "origin/main")).rejects.toThrow();
			const sub = path.join(fx.repoDir, "sub");
			await fs.mkdir(sub);

			const report = await recoverIfInterrupted(sub);
			expect(report).toMatchObject({ recovered: true, abortedRebase: true });
			expect(await exists(path.join(fx.repoDir, ".git", "rebase-merge"))).toBe(false);
		});

		describe("without an upstream", () => {
			it("keeps a local commit beyond preHead on a branch with no upstream", async () => {
				const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
				await git(fx.repoDir, "checkout", "-b", "no-upstream");
				await commitFile(fx.repoDir, "local.txt", "x\n", "local only");
				const head = await git(fx.repoDir, "rev-parse", "HEAD");
				await beginJournal(journal(preHead), fx.repoDir);
				const report = await recoverIfInterrupted(fx.repoDir);
				expect(report).toMatchObject({
					recovered: true,
					reset: false,
					skipped: "unpushed-commits",
				});
				expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(head);
				expect(await readJournal()).toBeNull();
			});

			it("keeps a local commit beyond preHead on a detached HEAD", async () => {
				const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
				await git(fx.repoDir, "checkout", "--detach");
				await commitFile(fx.repoDir, "local.txt", "x\n", "detached work");
				const head = await git(fx.repoDir, "rev-parse", "HEAD");
				await beginJournal(journal(preHead), fx.repoDir);
				const report = await recoverIfInterrupted(fx.repoDir);
				expect(report).toMatchObject({
					recovered: true,
					reset: false,
					skipped: "unpushed-commits",
				});
				expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(head);
				expect(await readJournal()).toBeNull();
			});

			it("resets cleanly with no upstream when HEAD equals preHead", async () => {
				const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
				await git(fx.repoDir, "checkout", "-b", "no-upstream");
				await beginJournal(journal(preHead), fx.repoDir);
				const report = await recoverIfInterrupted(fx.repoDir);
				expect(report).toMatchObject({ recovered: true, reset: true });
				expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(preHead);
				expect(await readJournal()).toBeNull();
			});

			it("reports a well-formed but absent preHead as unknown without throwing", async () => {
				const head = await git(fx.repoDir, "rev-parse", "HEAD");
				await beginJournal(journal("c".repeat(40)), fx.repoDir);
				const report = await recoverIfInterrupted(fx.repoDir);
				expect(report).toMatchObject({ reset: false, skipped: "unknown-pre-head" });
				expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(head);
			});
		});

		it("can be retried after a failure partway and then completes", async () => {
			const preHead = await git(fx.repoDir, "rev-parse", "HEAD");
			await git(fx.repoDir, "fetch", "origin");
			await pushConflictingUpstream(fx);
			await git(fx.repoDir, "fetch", "origin");
			await git(fx.repoDir, "merge", "--ff-only", "origin/main");
			await beginJournal(journal(preHead), fx.repoDir);
			const lock = path.join(fx.repoDir, ".git", "index.lock");
			await fs.writeFile(lock, "");
			await expect(recoverIfInterrupted(fx.repoDir)).rejects.toThrow();
			expect((await readJournal())?.preHead).toBe(preHead);
			await fs.rm(lock);
			const report = await recoverIfInterrupted(fx.repoDir);
			expect(report).toMatchObject({ recovered: true, reset: true });
			expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(preHead);
			expect(await readJournal()).toBeNull();
		});

		it("allows begin -> recover -> begin again", async () => {
			const head = await git(fx.repoDir, "rev-parse", "HEAD");
			await beginJournal(journal(head), fx.repoDir);
			await recoverIfInterrupted(fx.repoDir);
			await beginJournal(journal(head, { op: "push" }), fx.repoDir);
			expect(await readJournal()).toMatchObject({ op: "push", preHead: head });
		});

		it("is idempotent: a second call finds nothing to do", async () => {
			await beginJournal(journal(await git(fx.repoDir, "rev-parse", "HEAD")), fx.repoDir);
			expect((await recoverIfInterrupted(fx.repoDir))?.recovered).toBe(true);
			expect(await recoverIfInterrupted(fx.repoDir)).toBeNull();
		});
	});
});
