import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ALLOWED_GIT_ENV, gitClient, sanitizedGitEnv } from "../../src/git/client.js";

describe("gitClient environment allowlist", () => {
	let tmpDir: string;
	let bogusDir: string;
	const saved: Record<string, string | undefined> = {};
	const touched = ["GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME", "GIT_DIR", "GIT_WORK_TREE"];

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-client-"));
		bogusDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-bogus-"));
		for (const key of touched) saved[key] = process.env[key];
	});

	afterEach(() => {
		for (const key of touched) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
		fs.rmSync(tmpDir, { recursive: true, force: true });
		fs.rmSync(bogusDir, { recursive: true, force: true });
	});

	it("forwards allowlisted vars (GIT_AUTHOR_NAME) to git", async () => {
		process.env.GIT_AUTHOR_NAME = "Allowlisted Author";
		process.env.GIT_COMMITTER_NAME = "Allowlisted Committer";
		const git = gitClient(tmpDir);
		await git.init();
		fs.writeFileSync(path.join(tmpDir, "a.txt"), "a");
		await git.add("a.txt");
		await git.commit("msg");
		const out = await git.raw(["log", "-1", "--format=%an|%cn"]);
		expect(out.trim()).toBe("Allowlisted Author|Allowlisted Committer");
	});

	it("strips unlisted vars (GIT_DIR, GIT_WORK_TREE) from the child environment", async () => {
		process.env.GIT_DIR = path.join(bogusDir, "nope.git");
		process.env.GIT_WORK_TREE = bogusDir;
		const git = gitClient(tmpDir);
		await git.init();
		expect(fs.existsSync(path.join(tmpDir, ".git"))).toBe(true);
		expect(fs.existsSync(path.join(bogusDir, "nope.git"))).toBe(false);
		fs.writeFileSync(path.join(tmpDir, "b.txt"), "b");
		await git.add("b.txt");
		const tracked = await git.raw(["ls-files"]);
		expect(tracked.trim()).toBe("b.txt");
	});

	it("does not allowlist repo-redirecting or exec-path variables", () => {
		for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_EXEC_PATH", "GIT_CONFIG_COUNT"]) {
			expect(ALLOWED_GIT_ENV).not.toContain(key);
		}
	});

	it("allowlists SSH_ASKPASS so passphrase prompts work without a terminal", () => {
		expect(ALLOWED_GIT_ENV).toContain("SSH_ASKPASS");
	});
});

describe("sanitizedGitEnv", () => {
	const input: NodeJS.ProcessEnv = {
		GIT_DIR: "/x",
		GIT_WORK_TREE: "/y",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "a.b",
		GIT_CONFIG_VALUE_0: "c",
		GIT_EXEC_PATH: "/z",
		GIT_SSH_COMMAND: "ssh -i k",
		GIT_CONFIG_GLOBAL: "/g",
		GIT_AUTHOR_NAME: "A",
		PATH: "/bin",
		HOME: "/home/u",
		SSH_AUTH_SOCK: "/sock",
	};

	it("drops non-allowlisted GIT_* vars", () => {
		const out = sanitizedGitEnv(input);
		for (const k of [
			"GIT_DIR",
			"GIT_WORK_TREE",
			"GIT_CONFIG_COUNT",
			"GIT_CONFIG_KEY_0",
			"GIT_CONFIG_VALUE_0",
			"GIT_EXEC_PATH",
		])
			expect(out).not.toHaveProperty(k);
	});

	it("keeps allowlisted GIT_* vars and non-GIT vars", () => {
		const out = sanitizedGitEnv(input);
		for (const k of [
			"GIT_SSH_COMMAND",
			"GIT_CONFIG_GLOBAL",
			"GIT_AUTHOR_NAME",
			"PATH",
			"HOME",
			"SSH_AUTH_SOCK",
		])
			expect(out[k]).toBe(input[k]);
	});

	it("does not mutate its input", () => {
		const copy = { ...input };
		sanitizedGitEnv(input);
		expect(input).toEqual(copy);
	});
});
