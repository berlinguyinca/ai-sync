import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeEnvironment } from "../../src/core/environment.js";
import { PullBackup, PullBackupError } from "../../src/core/pull-backup.js";
import { SyncError, syncPull, syncStatus } from "../../src/core/sync-engine.js";
import { beginJournal, readJournal } from "../../src/core/sync-journal.js";
import { gitClient } from "../../src/git/client.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

const execFileAsync = promisify(execFile);
const isRoot = process.getuid?.() === 0;
const SECRET = "TOP-SECRET-FILE-CONTENT";

/** Claude environment rooted in the fixture HOME instead of the process HOME. */
class FixtureClaudeEnv extends ClaudeEnvironment {
	constructor(private readonly dir: string) {
		super();
	}
	override getConfigDir(): string {
		return this.dir;
	}
}

let fx: SyncFixture;
let claudeDir: string;
let env: ClaudeEnvironment;
let backupBase: string;
let prevState: string | undefined;
let stateRoot: string;

async function write(file: string, content = "x\n"): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
}

/** Commits `files` from a second clone of the remote and pushes, so the next pull has work. */
async function pushFromOtherMachine(files: Record<string, string>): Promise<void> {
	const other = path.join(path.dirname(fx.repoDir), "other");
	await execFileAsync("git", ["clone", fx.remoteDir, other]);
	await execFileAsync("git", ["config", "user.email", "o@test.com"], { cwd: other });
	await execFileAsync("git", ["config", "user.name", "Other"], { cwd: other });
	for (const [rel, content] of Object.entries(files)) await write(path.join(other, rel), content);
	await execFileAsync("git", ["add", "-A"], { cwd: other });
	await execFileAsync("git", ["commit", "-m", "remote change"], { cwd: other });
	await execFileAsync("git", ["push", "origin", "main"], { cwd: other });
}

async function head(): Promise<string> {
	return (await gitClient(fx.repoDir).revparse(["HEAD"])).trim();
}

function opts(extra: Record<string, unknown> = {}) {
	return { syncRepoDir: fx.repoDir, environments: [env], homeDir: fx.home, ...extra };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(e: unknown) => e,
	);
}

beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["claude"] });
	claudeDir = path.join(fx.home, ".claude");
	env = new FixtureClaudeEnv(claudeDir);
	backupBase = path.join(path.dirname(fx.repoDir), ".ai-sync-backups");
	stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-pull-errors-state-"));
	prevState = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = stateRoot;
});

afterEach(async () => {
	await fs.chmod(backupBase, 0o755).catch(() => undefined);
	if (prevState === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = prevState;
	await fs.rm(stateRoot, { recursive: true, force: true });
	await fx.cleanup();
});

async function makeV2(): Promise<void> {
	await write(path.join(fx.repoDir, ".sync-version"), "2\n");
	const git = gitClient(fx.repoDir);
	await git.add(".sync-version");
	await git.commit("v2");
	await git.push("origin", "main");
}

describe("syncPull backup failures abort the pull", () => {
	it.skipIf(isRoot)(
		"v2: unwritable backup base rejects with SyncError, HEAD unchanged",
		async () => {
			await makeV2();
			await write(path.join(claudeDir, "CLAUDE.md"), SECRET);
			await pushFromOtherMachine({ "claude/CLAUDE.md": "remote\n" });
			await fs.mkdir(backupBase, { recursive: true });
			await fs.chmod(backupBase, 0o500);
			const before = await head();

			const err = await rejection(syncPull(opts()));

			expect(err).toBeInstanceOf(SyncError);
			expect((err as SyncError).message).toContain(".ai-sync-backups");
			expect((err as SyncError).message).not.toContain(SECRET);
			expect(await head()).toBe(before);
			expect(await readJournal()).toBeNull();
			expect(await fs.readFile(path.join(claudeDir, "CLAUDE.md"), "utf-8")).toBe(SECRET);
		},
	);

	it.skipIf(isRoot)(
		"v2: an unreadable config file rejects with SyncError naming the env",
		async () => {
			await makeV2();
			const bad = path.join(claudeDir, "CLAUDE.md");
			await write(bad, SECRET);
			await pushFromOtherMachine({ "claude/CLAUDE.md": "remote\n" });
			await fs.chmod(bad, 0o000);
			const before = await head();
			try {
				const err = await rejection(syncPull(opts()));
				expect(err).toBeInstanceOf(SyncError);
				expect((err as SyncError).message).toContain("backup of claude failed");
				expect((err as SyncError).message).not.toContain(SECRET);
				expect((err as SyncError).cause).toBeInstanceOf(Error);
				expect(await head()).toBe(before);
			} finally {
				await fs.chmod(bad, 0o644);
			}
		},
	);

	it("v2: a config dir that does not exist (env not installed) is not a backup failure", async () => {
		await makeV2();
		await fs.rm(claudeDir, { recursive: true, force: true });
		await pushFromOtherMachine({ "claude/CLAUDE.md": "remote\n" });

		const result = await syncPull(opts());

		expect(result.filesApplied).toBe(1);
		expect(await fs.readFile(path.join(claudeDir, "CLAUDE.md"), "utf-8")).toBe("remote\n");
	});

	it.skipIf(isRoot)(
		"v1: unwritable backup base rejects with SyncError, HEAD unchanged",
		async () => {
			await write(path.join(claudeDir, "CLAUDE.md"), SECRET);
			await pushFromOtherMachine({ "CLAUDE.md": "remote\n" });
			await fs.mkdir(backupBase, { recursive: true });
			await fs.chmod(backupBase, 0o500);
			const before = await head();

			const err = await rejection(
				syncPull({ syncRepoDir: fx.repoDir, claudeDir, homeDir: fx.home }),
			);

			expect(err).toBeInstanceOf(SyncError);
			expect((err as SyncError).message).toContain("backup of");
			expect((err as SyncError).message).not.toContain(SECRET);
			expect(await head()).toBe(before);
			expect(await readJournal()).toBeNull();
		},
	);
});

/** Timestamped backup dirs that exist right now. */
async function backups(): Promise<string[]> {
	return fs.readdir(backupBase).catch(() => []);
}

describe("syncPull backs up only when it changes local files", () => {
	it("v2: repeated pulls with nothing new create no backup", async () => {
		await makeV2();
		await pushFromOtherMachine({ "claude/CLAUDE.md": "remote\n" });
		await write(path.join(claudeDir, "CLAUDE.md"), "local\n");
		const first = await syncPull(opts({ force: true }));
		expect(await backups()).toHaveLength(1);
		expect(await fs.readFile(path.join(first.backupDir, "claude", "CLAUDE.md"), "utf-8")).toBe(
			"local\n",
		);

		for (let i = 0; i < 3; i++) {
			const result = await syncPull(opts());
			expect(result.backupDir).toBe("");
			expect(result.fileChanges).toEqual([]);
			expect(result.message).not.toContain("Backup at");
		}
		expect(await backups()).toHaveLength(1);
	});

	it("v2: a local edit that the pull keeps creates no backup", async () => {
		await makeV2();
		await pushFromOtherMachine({ "claude/CLAUDE.md": "remote\n" });
		await syncPull(opts());
		const before = await backups();
		await write(path.join(claudeDir, "CLAUDE.md"), "local edit\n");

		expect((await syncPull(opts())).backupDir).toBe("");
		expect(await backups()).toEqual(before);
	});

	it("v2: a remote commit that changes no local file creates no backup", async () => {
		await makeV2();
		await write(path.join(claudeDir, "CLAUDE.md"), "local\n");
		await pushFromOtherMachine({ "NOTES.md": "not config\n" });
		const before = await head();

		expect((await syncPull(opts())).backupDir).toBe("");
		expect(await head()).not.toBe(before);
		expect(await backups()).toEqual([]);
	});

	it("v2: a remote deletion is backed up before the local file is removed", async () => {
		await makeV2();
		await pushFromOtherMachine({
			"claude/CLAUDE.md": "remote\n",
			"claude/commands/keep.md": "keep\n",
		});
		await syncPull(opts());
		const other = path.join(path.dirname(fx.repoDir), "other");
		await execFileAsync("git", ["rm", "claude/CLAUDE.md"], { cwd: other });
		await execFileAsync("git", ["commit", "-m", "delete"], { cwd: other });
		await execFileAsync("git", ["push", "origin", "main"], { cwd: other });

		const result = await syncPull(opts());

		await expect(fs.access(path.join(claudeDir, "CLAUDE.md"))).rejects.toThrow();
		expect(await fs.readFile(path.join(result.backupDir, "claude", "CLAUDE.md"), "utf-8")).toBe(
			"remote\n",
		);
	});

	it("v1: only a pull that changes files creates a backup", async () => {
		await write(path.join(claudeDir, "CLAUDE.md"), "local\n");
		await pushFromOtherMachine({ "CLAUDE.md": "remote\n" });
		const v1 = { syncRepoDir: fx.repoDir, claudeDir, homeDir: fx.home };

		const first = await syncPull(v1);
		expect(await fs.readFile(path.join(first.backupDir, "CLAUDE.md"), "utf-8")).toBe("local\n");
		expect((await syncPull(v1)).backupDir).toBe("");
		expect(await backups()).toHaveLength(1);
	});

	it.skipIf(isRoot)("a failed backup loses no update: the next pull still applies it", async () => {
		await makeV2();
		await pushFromOtherMachine({ "claude/CLAUDE.md": "one\n" });
		await syncPull(opts());
		const other = path.join(path.dirname(fx.repoDir), "other");
		await write(path.join(other, "claude/CLAUDE.md"), "two\n");
		await execFileAsync("git", ["commit", "-am", "two"], { cwd: other });
		await execFileAsync("git", ["push", "origin", "main"], { cwd: other });
		// An unpushed local commit makes the pull a real rebase, as on a drifted machine.
		await write(path.join(fx.repoDir, "NOTES.md"), "unpushed\n");
		const git = gitClient(fx.repoDir);
		await git.add("NOTES.md");
		await git.commit("unpushed");
		// The backup dir turns read-only during the rebase, after the up-front check passed.
		await fs.mkdir(backupBase, { recursive: true });
		const hook = path.join(fx.repoDir, ".git", "hooks", "post-rewrite");
		await write(hook, `#!/bin/sh\nchmod 500 '${backupBase}'\n`);
		await fs.chmod(hook, 0o755);
		const before = await head();

		expect(await rejection(syncPull(opts()))).toBeInstanceOf(PullBackupError);
		expect((await fs.stat(backupBase)).mode & 0o777).toBe(0o500);
		expect(await head()).toBe(before);
		expect(await readJournal()).toBeNull();
		await fs.rm(hook);
		expect(await fs.readFile(path.join(claudeDir, "CLAUDE.md"), "utf-8")).toBe("one\n");

		await fs.chmod(backupBase, 0o755);
		await syncPull(opts());
		expect(await fs.readFile(path.join(claudeDir, "CLAUDE.md"), "utf-8")).toBe("two\n");
	});
});

describe("PullBackup.ensure", () => {
	/** A pull that already moved the repo to a new commit but applied nothing locally yet. */
	async function pullInProgress() {
		await write(path.join(claudeDir, "CLAUDE.md"), "local\n");
		const preHead = await head();
		await beginJournal(
			{ op: "pull", startedAt: new Date().toISOString(), preHead, phase: "applying" },
			fx.repoDir,
		);
		await write(path.join(fx.repoDir, "CLAUDE.md"), "remote\n");
		await gitClient(fx.repoDir).add("CLAUDE.md");
		await gitClient(fx.repoDir).commit("remote");
		const source = {
			label: "claude",
			dir: claudeDir,
			subdir: "claude",
			listFiles: () => fs.readdir(claudeDir),
		};
		const backup = new PullBackup(fx.repoDir, backupBase, [source]);
		backup.rebasedHead = await head();
		return { preHead, source, backup };
	}

	it("records the backup in the journal before the first write", async () => {
		const { backup } = await pullInProgress();
		await backup.ensure();
		expect(backup.dir).not.toBe("");
		expect((await readJournal())?.backupDir).toBe(backup.dir);
	});

	it("takes no backup when there is no local file", async () => {
		const { backup } = await pullInProgress();
		await fs.rm(path.join(claudeDir, "CLAUDE.md"));
		await backup.ensure();
		expect(backup.dir).toBe("");
		expect(await backups()).toEqual([]);
	});

	it("puts the repo back after a failed copy, keeping untracked files", async () => {
		const { preHead, source, backup } = await pullInProgress();
		await write(path.join(fx.repoDir, "untracked.txt"), "mine\n");
		source.listFiles = async () => ["CLAUDE.md", "vanished.md"];

		expect(await rejection(backup.ensure())).toBeInstanceOf(PullBackupError);

		expect(await head()).toBe(preHead);
		expect(await readJournal()).toBeNull();
		expect(await backups()).toEqual([]);
		expect(await fs.readFile(path.join(fx.repoDir, "untracked.txt"), "utf-8")).toBe("mine\n");
	});

	it("does not drop a commit made in the sync repo while the pull was running", async () => {
		const { source, backup } = await pullInProgress();
		await write(path.join(fx.repoDir, "NOTES.md"), "mine\n");
		await gitClient(fx.repoDir).add("NOTES.md");
		await gitClient(fx.repoDir).commit("mine");
		const mine = await head();
		source.listFiles = async () => ["vanished.md"];

		expect(((await rejection(backup.ensure())) as Error).message).toContain(
			"could not be put back",
		);
		expect(await head()).toBe(mine);
	});

	it("says so and keeps the journal when the repo cannot be put back", async () => {
		const { source, backup } = await pullInProgress();
		await write(path.join(fx.repoDir, "CLAUDE.md"), "uncommitted\n");
		source.listFiles = async () => ["vanished.md"];

		const err = await rejection(backup.ensure());

		expect((err as Error).message).toContain("could not be put back");
		expect(await readJournal()).not.toBeNull();
		expect(await fs.readFile(path.join(fx.repoDir, "CLAUDE.md"), "utf-8")).toBe("uncommitted\n");
	});
});

describe("syncPull and syncStatus only swallow 'does not exist'", () => {
	it.skipIf(isRoot)(
		"syncStatus rejects with SyncError when the config dir is unreadable",
		async () => {
			await makeV2();
			await write(path.join(claudeDir, "CLAUDE.md"), SECRET);
			await fs.chmod(claudeDir, 0o000);
			try {
				const err = await rejection(syncStatus(opts()));
				expect(err).toBeInstanceOf(SyncError);
				expect((err as SyncError).message).toContain(".claude");
				expect((err as SyncError).message).not.toContain(SECRET);
			} finally {
				await fs.chmod(claudeDir, 0o755);
			}
		},
	);

	it("syncStatus treats a missing config dir as empty", async () => {
		await makeV2();
		await fs.rm(claudeDir, { recursive: true, force: true });
		const status = await syncStatus(opts());
		expect(status.syncedCount).toBe(0);
	});

	it.skipIf(isRoot)(
		"v1 syncStatus rejects with SyncError when the config dir is unreadable",
		async () => {
			await write(path.join(claudeDir, "CLAUDE.md"), SECRET);
			await fs.chmod(claudeDir, 0o000);
			try {
				const err = await rejection(
					syncStatus({ syncRepoDir: fx.repoDir, claudeDir, homeDir: fx.home }),
				);
				expect(err).toBeInstanceOf(SyncError);
			} finally {
				await fs.chmod(claudeDir, 0o755);
			}
		},
	);

	it("v2 pull deletes a local file the remote removed and keeps unrelated local files", async () => {
		await makeV2();
		await pushFromOtherMachine({ "claude/agents/a.md": "a\n", "claude/CLAUDE.md": "keep\n" });
		await syncPull(opts());
		await write(path.join(claudeDir, "local-only.md"), "mine\n");
		const other = path.join(path.dirname(fx.repoDir), "other");
		await execFileAsync("git", ["rm", "claude/agents/a.md"], { cwd: other });
		await execFileAsync("git", ["commit", "-m", "rm"], { cwd: other });
		await execFileAsync("git", ["push", "origin", "main"], { cwd: other });

		await syncPull(opts());

		await expect(fs.access(path.join(claudeDir, "agents", "a.md"))).rejects.toThrow();
		expect(await fs.readFile(path.join(claudeDir, "local-only.md"), "utf-8")).toBe("mine\n");
	});
});
