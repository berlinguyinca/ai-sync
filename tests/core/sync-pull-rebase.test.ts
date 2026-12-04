import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerPullCommand } from "../../src/cli/commands/pull.js";
import type { SyncOptions } from "../../src/core/sync-engine.js";
import { syncPull } from "../../src/core/sync-engine.js";
import {
	advanceJournal,
	beginJournal,
	clearJournal,
	readJournal,
} from "../../src/core/sync-journal.js";
import { gitClient } from "../../src/git/client.js";
import { addFiles, addRemote, commitFiles, initRepo } from "../../src/git/repo.js";

interface Rig {
	options: SyncOptions;
	syncRepoDir: string;
	otherDir: string;
	claudeDir: string;
}

async function cloneWithIdentity(bareDir: string, dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	await initRepo(dir);
	await gitClient(dir).addConfig("user.email", "test@test.com");
	await gitClient(dir).addConfig("user.name", "Test");
	await addRemote(dir, "origin", bareDir);
}

/** Real bare remote + the local sync repo + a second machine's clone, all on real git. */
async function createRig(baseDir: string): Promise<Rig> {
	const bareDir = path.join(baseDir, "bare.git");
	const syncRepoDir = path.join(baseDir, "sync-repo");
	const otherDir = path.join(baseDir, "other-repo");
	const claudeDir = path.join(baseDir, "home", ".claude");
	await fs.mkdir(bareDir, { recursive: true });
	await gitClient(bareDir).init(["--bare", "--initial-branch=main"]);

	await cloneWithIdentity(bareDir, syncRepoDir);
	await fs.writeFile(path.join(syncRepoDir, "CLAUDE.md"), "base\n");
	await addFiles(syncRepoDir, ["CLAUDE.md"]);
	await commitFiles(syncRepoDir, "initial commit");
	await gitClient(syncRepoDir).push("origin", "main");
	await gitClient(syncRepoDir).branch(["--set-upstream-to=origin/main", "main"]);

	await cloneWithIdentity(bareDir, otherDir);
	await gitClient(otherDir).fetch("origin", "main");
	await gitClient(otherDir).checkout(["-B", "main", "origin/main"]);

	await fs.mkdir(path.join(claudeDir, "agents"), { recursive: true });
	await fs.writeFile(path.join(claudeDir, "CLAUDE.md"), "base\n");
	await fs.writeFile(path.join(claudeDir, "agents", "keep.md"), "local agent\n");

	return {
		options: { claudeDir, syncRepoDir, homeDir: path.join(baseDir, "home"), noProvision: true },
		syncRepoDir,
		otherDir,
		claudeDir,
	};
}

async function remoteCommit(rig: Rig, file: string, content: string): Promise<void> {
	await fs.writeFile(path.join(rig.otherDir, file), content);
	await addFiles(rig.otherDir, [file]);
	await commitFiles(rig.otherDir, `remote edit ${file}`);
	await gitClient(rig.otherDir).push("origin", "main");
}

async function localCommit(rig: Rig, file: string, content: string): Promise<void> {
	await fs.writeFile(path.join(rig.syncRepoDir, file), content);
	await addFiles(rig.syncRepoDir, [file]);
	await commitFiles(rig.syncRepoDir, `local edit ${file}`);
}

async function head(dir: string): Promise<string> {
	return (await gitClient(dir).revparse(["HEAD"])).trim();
}

async function snapshot(dir: string): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	const walk = async (d: string): Promise<void> => {
		for (const e of await fs.readdir(d, { withFileTypes: true })) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) await walk(p);
			else out[path.relative(dir, p)] = await fs.readFile(p, "utf-8");
		}
	};
	await walk(dir);
	return out;
}

describe("syncPull (fetch + rebase + journal)", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-pull-rebase-"));
	});

	afterEach(async () => {
		await clearJournal();
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	it("applies a clean remote change and clears the journal", async () => {
		const rig = await createRig(tmpDir);
		await remoteCommit(rig, "CLAUDE.md", "remote\n");

		const result = await syncPull(rig.options);

		expect(result.conflict).toBeUndefined();
		expect(await fs.readFile(path.join(rig.claudeDir, "CLAUDE.md"), "utf-8")).toBe("remote\n");
		expect(await readJournal()).toBeNull();
	});

	it("rebases local commits onto the remote and applies the result", async () => {
		const rig = await createRig(tmpDir);
		await localCommit(rig, "local-note.md", "local only\n");
		await remoteCommit(rig, "CLAUDE.md", "remote\n");

		const result = await syncPull(rig.options);

		expect(result.conflict).toBeUndefined();
		expect(await fs.readFile(path.join(rig.claudeDir, "CLAUDE.md"), "utf-8")).toBe("remote\n");
		expect(await readJournal()).toBeNull();
	});

	it("on a conflicting remote edit leaves every local config file byte-identical", async () => {
		const rig = await createRig(tmpDir);
		await localCommit(rig, "CLAUDE.md", "local edit\n");
		await remoteCommit(rig, "CLAUDE.md", "remote edit\n");
		const before = await snapshot(path.dirname(rig.claudeDir));
		const headBefore = await head(rig.syncRepoDir);

		const result = await syncPull(rig.options);

		expect(result.conflict?.files).toContain("CLAUDE.md");
		expect(result.filesApplied).toBe(0);
		expect(result.fileChanges).toEqual([]);
		expect(await snapshot(path.dirname(rig.claudeDir))).toEqual(before);
		expect(await head(rig.syncRepoDir)).toBe(headBefore);
		expect((await gitClient(rig.syncRepoDir).status()).isClean()).toBe(true);
		expect(await readJournal()).toBeNull();
	});

	it("leaves no journal behind after a dry run", async () => {
		const rig = await createRig(tmpDir);
		await remoteCommit(rig, "CLAUDE.md", "remote\n");

		const result = await syncPull({ ...rig.options, dryRun: true });

		expect(result.dryRun).toBe(true);
		expect(await readJournal()).toBeNull();
	});

	it("recovers a pull killed after beginJournal, then completes the pull", async () => {
		const rig = await createRig(tmpDir);
		const preHead = await head(rig.syncRepoDir);
		await beginJournal(
			{ op: "pull", startedAt: new Date().toISOString(), preHead, phase: "fetched" },
			rig.syncRepoDir,
		);
		await advanceJournal("applying");
		// The killed run had already fast-forwarded the repo before dying.
		await remoteCommit(rig, "CLAUDE.md", "remote\n");
		await gitClient(rig.syncRepoDir).pull("origin", "main");
		expect(await head(rig.syncRepoDir)).not.toBe(preHead);

		const result = await syncPull(rig.options);

		expect(result.conflict).toBeUndefined();
		expect(await readJournal()).toBeNull();
		expect(await fs.readFile(path.join(rig.claudeDir, "CLAUDE.md"), "utf-8")).toBe("remote\n");
	});

	it("does not leave a journal behind when fetch fails", async () => {
		const rig = await createRig(tmpDir);
		await gitClient(rig.syncRepoDir).remote([
			"set-url",
			"origin",
			path.join(tmpDir, "missing.git"),
		]);

		await expect(syncPull(rig.options)).rejects.toThrow();
		expect(await readJournal()).toBeNull();
	});

	it("CLI prints the conflicting files and exits 1", async () => {
		const rig = await createRig(tmpDir);
		await localCommit(rig, "CLAUDE.md", "local edit\n");
		await remoteCommit(rig, "CLAUDE.md", "remote edit\n");
		const errors: string[] = [];
		const errSpy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
			errors.push(a.join(" "));
		});
		const savedExit = process.exitCode;
		process.exitCode = undefined;
		try {
			const program = new Command();
			registerPullCommand(program);
			await program.parseAsync([
				"node",
				"test",
				"pull",
				"--repo-path",
				rig.syncRepoDir,
				"--claude-dir",
				rig.claudeDir,
				"--no-provision",
			]);
			expect(process.exitCode).toBe(1);
			expect(errors.join("\n")).toContain("CLAUDE.md");
		} finally {
			errSpy.mockRestore();
			process.exitCode = savedExit;
		}
	});
});
