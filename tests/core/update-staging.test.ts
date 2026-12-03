import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	clearFailure,
	failureFilePath,
	prevDirFor,
	stageCandidate,
	stagingDirFor,
	swapInstall,
	writeFailure,
} from "../../src/core/update-staging.js";
import { performUpdate, startupUpdateCheck } from "../../src/core/updater.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: "pipe" }).trim();
}

const PACKAGE_JSON = JSON.stringify({
	name: "fixture-install",
	version: "1.0.0",
	scripts: { build: "node build.js", test: "node test.js" },
});
const LOCK_JSON = JSON.stringify({
	name: "fixture-install",
	version: "1.0.0",
	lockfileVersion: 3,
	requires: true,
	packages: { "": { name: "fixture-install", version: "1.0.0" } },
});

interface Fixture {
	root: string;
	installDir: string;
	work: string;
	/** Commits a new version to the remote main and returns its SHA. */
	publish(opts: { version: string; failing?: "build" | "test" | "install" }): string;
}

function createFixture(): Fixture {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "update-staging-")));
	const remote = path.join(root, "remote.git");
	const work = path.join(root, "work");
	const installDir = path.join(root, "install");
	git(root, "init", "--bare", "--initial-branch=main", remote);
	git(root, "clone", "-q", remote, work);
	const fixture: Fixture = {
		root,
		installDir,
		work,
		publish({ version, failing }) {
			fs.writeFileSync(path.join(work, "package.json"), PACKAGE_JSON);
			fs.writeFileSync(
				path.join(work, "package-lock.json"),
				failing === "install" ? "{ not json" : LOCK_JSON,
			);
			fs.writeFileSync(path.join(work, "VERSION"), version);
			fs.writeFileSync(
				path.join(work, "build.js"),
				`const fs=require("fs");${
					failing === "build" ? "process.exit(3);" : ""
				}fs.writeFileSync("BUILT",fs.readFileSync("VERSION"));`,
			);
			fs.writeFileSync(
				path.join(work, "test.js"),
				failing === "test" ? 'console.error("boom");process.exit(1);' : "",
			);
			git(work, "add", "package.json", "package-lock.json", "VERSION", "build.js", "test.js");
			git(work, "commit", "-q", "-m", `v${version}`);
			git(work, "push", "-q", "origin", "main");
			return git(work, "rev-parse", "HEAD");
		},
	};
	fixture.publish({ version: "1" });
	git(root, "clone", "-q", remote, installDir);
	fs.writeFileSync(path.join(installDir, "BUILT"), "1");
	return fixture;
}

describe("update staging", () => {
	let fx: Fixture;
	let originalInstallDir: string | undefined;

	beforeEach(() => {
		fx = createFixture();
		originalInstallDir = process.env.AI_SYNC_INSTALL_DIR;
		process.env.AI_SYNC_INSTALL_DIR = fx.installDir;
		process.env.XDG_STATE_HOME = path.join(fx.root, "state");
	});

	afterEach(() => {
		if (originalInstallDir === undefined) delete process.env.AI_SYNC_INSTALL_DIR;
		else process.env.AI_SYNC_INSTALL_DIR = originalInstallDir;
		delete process.env.XDG_STATE_HOME;
		fs.rmSync(fx.root, { recursive: true, force: true });
	});

	const failureRecord = (): { step: string; sha?: string; detail: string } =>
		JSON.parse(fs.readFileSync(failureFilePath(), "utf-8"));
	const installedVersion = (): string =>
		fs.readFileSync(path.join(fx.installDir, "VERSION"), "utf-8");

	describe("stageCandidate", () => {
		it("builds and tests a good commit in a staging dir", async () => {
			const sha = fx.publish({ version: "2" });
			const out = await stageCandidate(fx.installDir, sha);
			expect(out).toEqual({ ok: true, dir: stagingDirFor(fx.installDir, sha), sha });
			expect(fs.readFileSync(path.join(stagingDirFor(fx.installDir, sha), "BUILT"), "utf-8")).toBe(
				"2",
			);
			expect(installedVersion()).toBe("1");
		});

		it.each([
			"install",
			"build",
			"test",
		] as const)("reports a %s failure and cleans up", async (step) => {
			const before = git(fx.installDir, "rev-parse", "HEAD");
			const sha = fx.publish({ version: "2", failing: step });
			const out = await stageCandidate(fx.installDir, sha);
			expect(out).toMatchObject({ ok: false, step });
			expect(fs.existsSync(stagingDirFor(fx.installDir, sha))).toBe(false);
			expect(git(fx.installDir, "rev-parse", "HEAD")).toBe(before);
			expect(installedVersion()).toBe("1");
		});

		it("reports a clone failure for an unknown commit", async () => {
			const out = await stageCandidate(fx.installDir, "0".repeat(40));
			expect(out).toMatchObject({ ok: false, step: "clone" });
		});

		it("rejects a malformed commit id", async () => {
			const out = await stageCandidate(fx.installDir, "--upload-pack=x");
			expect(out).toMatchObject({ ok: false, step: "clone" });
		});

		it("reports a clone failure when the install has no origin", async () => {
			fs.rmSync(path.join(fx.installDir, ".git"), { recursive: true, force: true });
			const out = await stageCandidate(fx.installDir, "a".repeat(40));
			expect(out).toMatchObject({ ok: false, step: "clone" });
		});
	});

	describe("swapInstall", () => {
		it("moves the old install to .prev and the staged dir into place", async () => {
			const sha = fx.publish({ version: "2" });
			const staged = await stageCandidate(fx.installDir, sha);
			if (!staged.ok) throw new Error("stage failed");
			await swapInstall(fx.installDir, staged.dir);
			expect(installedVersion()).toBe("2");
			expect(fs.readFileSync(path.join(prevDirFor(fx.installDir), "VERSION"), "utf-8")).toBe("1");
			expect(fs.existsSync(staged.dir)).toBe(false);
		});

		it("replaces an older .prev", async () => {
			fs.mkdirSync(prevDirFor(fx.installDir));
			fs.writeFileSync(path.join(prevDirFor(fx.installDir), "stale"), "x");
			const staged = path.join(fx.root, "staged");
			fs.mkdirSync(staged);
			await swapInstall(fx.installDir, staged);
			expect(fs.existsSync(path.join(prevDirFor(fx.installDir), "stale"))).toBe(false);
			expect(fs.existsSync(path.join(prevDirFor(fx.installDir), "VERSION"))).toBe(true);
		});

		it("rolls back when the staged dir cannot be moved", async () => {
			const staged = path.join(fx.root, "staged");
			fs.mkdirSync(staged);
			await expect(
				swapInstall(fx.installDir, staged, {
					afterBackup: () => fs.rmSync(staged, { recursive: true }),
				}),
			).rejects.toThrow();
			expect(installedVersion()).toBe("1");
			expect(fs.existsSync(path.join(fx.installDir, ".git"))).toBe(true);
		});
	});

	describe("failure record", () => {
		it("writes and clears update-failure.json", () => {
			writeFailure("test", "boom", "abc1234");
			expect(failureRecord()).toMatchObject({ step: "test", detail: "boom", sha: "abc1234" });
			clearFailure();
			expect(fs.existsSync(failureFilePath())).toBe(false);
		});

		it("omits sha when absent and never throws if the state dir is unwritable", () => {
			writeFailure("fetch", "net down");
			expect(failureRecord().sha).toBeUndefined();
			process.env.XDG_STATE_HOME = path.join(fx.installDir, "VERSION", "nope");
			expect(() => writeFailure("fetch", "x")).not.toThrow();
		});
	});

	describe("performUpdate", () => {
		it("swaps in a passing update and keeps the previous version", async () => {
			const sha = fx.publish({ version: "2" });
			const res = await performUpdate(true);
			expect(res.updated).toBe(true);
			expect(res.message).toContain(sha.slice(0, 7));
			expect(installedVersion()).toBe("2");
			expect(git(fx.installDir, "rev-parse", "HEAD")).toBe(sha);
			expect(fs.readFileSync(path.join(prevDirFor(fx.installDir), "VERSION"), "utf-8")).toBe("1");
			expect(fs.existsSync(failureFilePath())).toBe(false);
		});

		it("stays on the old SHA and records the failing step when npm test fails", async () => {
			const before = git(fx.installDir, "rev-parse", "HEAD");
			const bad = fx.publish({ version: "2", failing: "test" });
			const res = await performUpdate(true);
			expect(res.updated).toBe(false);
			expect(res.message).toContain("failed at test");
			expect(git(fx.installDir, "rev-parse", "HEAD")).toBe(before);
			expect(installedVersion()).toBe("1");
			expect(fs.existsSync(prevDirFor(fx.installDir))).toBe(false);
			expect(failureRecord()).toMatchObject({ step: "test", sha: bad });
		});

		it("clears a stale failure record after a later good update", async () => {
			fx.publish({ version: "2", failing: "build" });
			await performUpdate(true);
			expect(failureRecord().step).toBe("build");
			fx.publish({ version: "3" });
			expect((await performUpdate(true)).updated).toBe(true);
			expect(fs.existsSync(failureFilePath())).toBe(false);
		});

		it("reports up to date when the remote has not moved", async () => {
			const res = await performUpdate(true);
			expect(res).toEqual({ updated: false, message: "Already up to date" });
		});

		it("skips when checked recently unless forced", async () => {
			fs.writeFileSync(path.join(fx.installDir, ".last-update-check"), String(Date.now()));
			fx.publish({ version: "2" });
			const res = await performUpdate(false);
			expect(res.message).toContain("checked recently");
			expect(installedVersion()).toBe("1");
		});

		it("records a fetch failure and rethrows when the remote is unreachable", async () => {
			git(fx.installDir, "remote", "set-url", "origin", path.join(fx.root, "nope.git"));
			await expect(performUpdate(true)).rejects.toThrow();
			expect(failureRecord().step).toBe("fetch");
		});
	});

	describe("startupUpdateCheck", () => {
		it("only notifies; never stages or swaps", async () => {
			const before = git(fx.installDir, "rev-parse", "HEAD");
			const sha = fx.publish({ version: "2" });
			const res = await startupUpdateCheck();
			expect(res?.notice).toBe(
				`ai-sync: update available (${sha.slice(0, 7)}) \u2014 run \`ai-sync update\``,
			);
			expect(res?.warning).toBeUndefined();
			expect(git(fx.installDir, "rev-parse", "HEAD")).toBe(before);
			expect(installedVersion()).toBe("1");
			expect(fs.existsSync(prevDirFor(fx.installDir))).toBe(false);
			expect(fs.readdirSync(fx.root).some((n) => n.includes(".staging-"))).toBe(false);
		});

		it("warns when the available sha already failed", async () => {
			const bad = fx.publish({ version: "2", failing: "test" });
			await performUpdate(true);
			fs.rmSync(path.join(fx.installDir, ".last-update-check"), { force: true });
			const res = await startupUpdateCheck();
			expect(res?.notice).toContain(bad.slice(0, 7));
			expect(res?.warning).toContain("test");
			expect(res?.warning).toContain(bad.slice(0, 7));
		});

		it("does not warn about a failure for a different sha", async () => {
			fx.publish({ version: "2", failing: "build" });
			await performUpdate(true);
			fx.publish({ version: "3" });
			fs.rmSync(path.join(fx.installDir, ".last-update-check"), { force: true });
			const res = await startupUpdateCheck();
			expect(res?.warning).toBeUndefined();
		});

		it("returns null when checked recently", async () => {
			fs.writeFileSync(path.join(fx.installDir, ".last-update-check"), String(Date.now()));
			fx.publish({ version: "2" });
			expect(await startupUpdateCheck()).toBeNull();
		});

		it("never throws when the remote is unreachable", async () => {
			git(fx.installDir, "remote", "set-url", "origin", path.join(fx.root, "nope.git"));
			expect(await startupUpdateCheck()).toBeNull();
			expect(failureRecord().step).toBe("fetch");
		});

		it("returns null when already up to date", async () => {
			expect(await startupUpdateCheck()).toBeNull();
		});
	});

	describe("review fixes", () => {
		it("carries untracked and allowlisted machine-local state across the swap", async () => {
			fs.writeFileSync(path.join(fx.installDir, ".gitignore"), ".environments.json\n");
			fs.writeFileSync(path.join(fx.installDir, ".environments.json"), '{"a":1}');
			fs.writeFileSync(path.join(fx.installDir, "local-note.txt"), "keep me");
			fs.mkdirSync(path.join(fx.installDir, "sub"));
			fs.writeFileSync(path.join(fx.installDir, "sub", "x.txt"), "nested");
			fs.writeFileSync(path.join(fx.installDir, ".last-update-check"), "1");
			fx.publish({ version: "2" });
			expect((await performUpdate(true)).updated).toBe(true);
			const read = (f: string): string => fs.readFileSync(path.join(fx.installDir, f), "utf-8");
			expect(read(".environments.json")).toBe('{"a":1}');
			expect(read("local-note.txt")).toBe("keep me");
			expect(read("sub/x.txt")).toBe("nested");
			expect(installedVersion()).toBe("2");
		});

		it("does not copy node_modules or dist from the old install", async () => {
			fs.mkdirSync(path.join(fx.installDir, "node_modules", "old"), { recursive: true });
			fs.writeFileSync(path.join(fx.installDir, "node_modules", "old", "f"), "x");
			fx.publish({ version: "2" });
			await performUpdate(true);
			expect(fs.existsSync(path.join(fx.installDir, "node_modules", "old"))).toBe(false);
		});

		it("survives two consecutive updates", async () => {
			fx.publish({ version: "2" });
			expect((await performUpdate(true)).updated).toBe(true);
			const v3 = fx.publish({ version: "3" });
			const res = await performUpdate(true);
			expect(res.updated).toBe(true);
			expect(git(fx.installDir, "rev-parse", "HEAD")).toBe(v3);
			expect(fs.readFileSync(path.join(prevDirFor(fx.installDir), "VERSION"), "utf-8")).toBe("2");
		});

		it("still succeeds when the state dir is unwritable", async () => {
			fx.publish({ version: "2" });
			process.env.XDG_STATE_HOME = path.join(fx.installDir, "VERSION", "nope");
			const res = await performUpdate(true);
			expect(res.updated).toBe(true);
		});

		it("clears a stale failure record when already up to date", async () => {
			writeFailure("test", "old", "abc1234");
			await performUpdate(true);
			expect(fs.existsSync(failureFilePath())).toBe(false);
		});

		it("sweeps stale staging dirs before staging", async () => {
			const stale = `${fx.installDir}.staging-deadbeef`;
			fs.mkdirSync(stale);
			const sha = fx.publish({ version: "2" });
			await stageCandidate(fx.installDir, sha);
			expect(fs.existsSync(stale)).toBe(false);
		});

		it("names the .prev path and restore command when rollback fails", async () => {
			const staged = path.join(fx.root, "staged");
			fs.mkdirSync(staged);
			// A non-empty directory at installDir after the first rename makes both the
			// forward rename and the rollback fail.
			const err = await swapInstall(fx.installDir, staged, {
				afterBackup: () => {
					fs.mkdirSync(fx.installDir);
					fs.writeFileSync(path.join(fx.installDir, "blocker"), "x");
					fs.rmSync(staged, { recursive: true });
				},
			}).catch((e: Error) => e);
			expect(err).toBeInstanceOf(Error);
			expect((err as Error).message).toContain(prevDirFor(fx.installDir));
			expect((err as Error).message).toContain(`mv ${prevDirFor(fx.installDir)} ${fx.installDir}`);
			expect(failureRecord().step).toBe("swap");
		});

		it("records a rev-parse failure after fetch as step fetch", async () => {
			fs.writeFileSync(path.join(fx.installDir, ".git", "refs", "remotes", "origin", "main"), "");
			git(fx.installDir, "remote", "set-url", "origin", path.join(fx.root, "nope.git"));
			await expect(performUpdate(true)).rejects.toThrow();
			expect(failureRecord().step).toBe("fetch");
		});
	});

	describe("ambient git environment", () => {
		const leaked = ["GIT_DIR", "GIT_WORK_TREE"] as const;
		const saved: Record<string, string | undefined> = {};
		const restore = (): void => {
			for (const k of leaked) {
				if (saved[k] === undefined) delete process.env[k];
				else process.env[k] = saved[k];
			}
		};
		beforeEach(() => {
			for (const k of leaked) saved[k] = process.env[k];
		});
		afterEach(restore);

		it("performUpdate ignores a leaked GIT_DIR and GIT_WORK_TREE", async () => {
			const sha = fx.publish({ version: "2" });
			process.env.GIT_DIR = path.join(fx.root, "no-such-git-dir");
			process.env.GIT_WORK_TREE = fx.root;
			const res = await performUpdate(true);
			restore();
			expect(res.message).toContain(sha.slice(0, 7));
			expect(res.updated).toBe(true);
			expect(git(fx.installDir, "rev-parse", "HEAD")).toBe(sha);
		});

		it("stageCandidate ignores a leaked GIT_DIR", async () => {
			const sha = fx.publish({ version: "2" });
			process.env.GIT_DIR = path.join(fx.root, "no-such-git-dir");
			const out = await stageCandidate(fx.installDir, sha);
			expect(out).toMatchObject({ ok: true, sha });
		});
	});
});
