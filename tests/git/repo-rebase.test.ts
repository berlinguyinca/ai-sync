import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fetchAndRebase } from "../../src/git/repo.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await run(
		"git",
		["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
		{ cwd },
	);
	return stdout.trim();
}

async function commitFile(dir: string, file: string, content: string, msg: string): Promise<void> {
	await fs.writeFile(path.join(dir, file), content);
	await git(dir, "add", file);
	await git(dir, "commit", "-m", msg);
}

describe("fetchAndRebase", () => {
	let fx: SyncFixture;
	let other: string;

	beforeEach(async () => {
		fx = await createSyncFixture();
		other = path.join(path.dirname(fx.repoDir), "other");
		await git(path.dirname(fx.repoDir), "clone", fx.remoteDir, other);
		await git(other, "checkout", "-B", "main", "origin/main");
	});

	afterEach(async () => {
		await fx.cleanup();
	});

	it("returns up-to-date when nothing new on the remote", async () => {
		const head = await git(fx.repoDir, "rev-parse", "HEAD");
		expect(await fetchAndRebase(fx.repoDir)).toEqual({ kind: "up-to-date", head });
	});

	it("returns up-to-date when only local commits are ahead", async () => {
		await commitFile(fx.repoDir, "local.txt", "x\n", "local");
		const head = await git(fx.repoDir, "rev-parse", "HEAD");
		expect(await fetchAndRebase(fx.repoDir)).toEqual({ kind: "up-to-date", head });
	});

	it("fast-forwards when local has no new commits", async () => {
		const from = await git(fx.repoDir, "rev-parse", "HEAD");
		await commitFile(other, "remote.txt", "r\n", "remote");
		await git(other, "push", "origin", "main");
		const to = await git(other, "rev-parse", "HEAD");
		expect(await fetchAndRebase(fx.repoDir)).toEqual({ kind: "fast-forward", from, to });
		expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(to);
	});

	it("rebases non-overlapping edits and keeps the local commit", async () => {
		await commitFile(other, "remote.txt", "r\n", "remote");
		await git(other, "push", "origin", "main");
		await commitFile(fx.repoDir, "local.txt", "l\n", "local change");
		const from = await git(fx.repoDir, "rev-parse", "HEAD");
		const result = await fetchAndRebase(fx.repoDir);
		expect(result.kind).toBe("rebased");
		if (result.kind !== "rebased") throw new Error("unreachable");
		expect(result.from).toBe(from);
		expect(result.to).toBe(await git(fx.repoDir, "rev-parse", "HEAD"));
		expect(await git(fx.repoDir, "log", "-1", "--format=%s")).toBe("local change");
		await fs.access(path.join(fx.repoDir, "remote.txt"));
		await fs.access(path.join(fx.repoDir, "local.txt"));
	});

	it("returns conflict, aborts the rebase and leaves HEAD unchanged", async () => {
		await commitFile(other, "README.md", "remote edit\n", "remote edit");
		await git(other, "push", "origin", "main");
		await commitFile(fx.repoDir, "README.md", "local edit\n", "local edit");
		const before = await git(fx.repoDir, "rev-parse", "HEAD");

		const result = await fetchAndRebase(fx.repoDir);

		expect(result).toEqual({ kind: "conflict", files: ["README.md"], head: before });
		expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(before);
		expect(await git(fx.repoDir, "status", "--porcelain")).toBe("");
		const gitDir = path.resolve(fx.repoDir, await git(fx.repoDir, "rev-parse", "--git-dir"));
		await expect(fs.access(path.join(gitDir, "rebase-merge"))).rejects.toThrow();
		await expect(fs.access(path.join(gitDir, "rebase-apply"))).rejects.toThrow();
		expect(await fs.readFile(path.join(fx.repoDir, "README.md"), "utf8")).toBe("local edit\n");
	});

	it("honors custom remote and branch arguments", async () => {
		await git(other, "checkout", "-b", "dev");
		await commitFile(other, "dev.txt", "d\n", "dev");
		await git(other, "push", "origin", "dev");
		const from = await git(fx.repoDir, "rev-parse", "HEAD");
		const result = await fetchAndRebase(fx.repoDir, "origin", "dev");
		expect(result.kind).toBe("fast-forward");
		expect(result).toMatchObject({ from });
	});

	it("propagates errors that are not conflicts", async () => {
		await expect(fetchAndRebase(fx.repoDir, "nonexistent")).rejects.toThrow();
	});

	it("rejects without touching uncommitted work when the rebase cannot start", async () => {
		await commitFile(other, "README.md", "remote edit\n", "remote edit");
		await git(other, "push", "origin", "main");
		await commitFile(fx.repoDir, "local.txt", "l\n", "local change");
		await fs.writeFile(path.join(fx.repoDir, "README.md"), "uncommitted\n");
		const before = await git(fx.repoDir, "rev-parse", "HEAD");

		await expect(fetchAndRebase(fx.repoDir)).rejects.toThrow();

		expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(before);
		const gitDir = path.resolve(fx.repoDir, await git(fx.repoDir, "rev-parse", "--git-dir"));
		await expect(fs.access(path.join(gitDir, "rebase-merge"))).rejects.toThrow();
		await expect(fs.access(path.join(gitDir, "rebase-apply"))).rejects.toThrow();
		expect(await fs.readFile(path.join(fx.repoDir, "README.md"), "utf8")).toBe("uncommitted\n");
	});

	it("refuses to run while a rebase is already in progress and leaves it intact", async () => {
		await commitFile(other, "README.md", "remote edit\n", "remote edit");
		await git(other, "push", "origin", "main");
		await commitFile(fx.repoDir, "README.md", "local edit\n", "local edit");
		await git(fx.repoDir, "fetch", "origin", "main");
		await expect(git(fx.repoDir, "rebase", "origin/main")).rejects.toThrow();
		const gitDir = path.resolve(fx.repoDir, await git(fx.repoDir, "rev-parse", "--git-dir"));
		await fs.access(path.join(gitDir, "rebase-merge"));

		await expect(fetchAndRebase(fx.repoDir)).rejects.toThrow(/rebase.*in progress/i);

		await fs.access(path.join(gitDir, "rebase-merge"));
	});
});
