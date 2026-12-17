import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanHistory, writeHistoryReport } from "../../../src/core/secrets/history-scan.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

// Built from fragments so no literal credential-shaped string sits in the repo.
const ghToken = ["gh", "p_", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"].join("");

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commitFile(repo: string, rel: string, content: string, msg: string): string {
	fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
	fs.writeFileSync(path.join(repo, rel), content);
	git(repo, "add", rel);
	git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", msg);
	return git(repo, "rev-parse", "HEAD");
}

describe("scanHistory", () => {
	let fx: SyncFixture;
	let prevHome: string | undefined;
	let prevState: string | undefined;

	beforeEach(async () => {
		fx = await createSyncFixture();
		prevHome = process.env.HOME;
		prevState = process.env.XDG_STATE_HOME;
		process.env.HOME = fx.home;
		process.env.XDG_STATE_HOME = path.join(fx.home, "state");
	});
	afterEach(async () => {
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		if (prevState === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = prevState;
		await fx.cleanup();
	});

	it("finds a token committed then deleted, with its original commit", async () => {
		const first = commitFile(fx.repoDir, "cfg/a.json", `{\n"t": "${ghToken}"\n}\n`, "add");
		git(fx.repoDir, "rm", "-q", "cfg/a.json");
		git(fx.repoDir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "remove");
		commitFile(fx.repoDir, "other.md", "clean\n", "clean");
		const head = git(fx.repoDir, "rev-parse", "HEAD");

		const result = await scanHistory(fx.repoDir);

		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]).toMatchObject({ commit: first, path: "cfg/a.json", line: 2 });
		expect(result.findings[0]?.ruleId).toMatch(/github/i);
		expect(result.blobs).toBeGreaterThanOrEqual(3);
		expect(git(fx.repoDir, "rev-parse", "HEAD")).toBe(head);
		expect(JSON.stringify(result)).not.toContain(ghToken);
	});

	it("scans a blob shared by two paths once and reports the earliest commit", async () => {
		const first = commitFile(fx.repoDir, "one.txt", `T=${ghToken}\n`, "one");
		commitFile(fx.repoDir, "two.txt", `T=${ghToken}\n`, "two");
		const result = await scanHistory(fx.repoDir);
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]?.commit).toBe(first);
	});

	it("includes blobs only reachable from other branches and skips binary/oversized", async () => {
		git(fx.repoDir, "checkout", "-q", "-b", "side");
		const sideCommit = commitFile(fx.repoDir, "side.txt", `T=${ghToken}\n`, "side");
		git(fx.repoDir, "checkout", "-q", "main");
		commitFile(fx.repoDir, "bin.dat", `\u0000${ghToken}`, "bin");
		const result = await scanHistory(fx.repoDir);
		expect(result.findings.map((f) => f.commit)).toEqual([sideCommit]);
		expect(result.skipped).toBeGreaterThanOrEqual(1);
	});

	it("returns no findings for a clean repo", async () => {
		const result = await scanHistory(fx.repoDir);
		expect(result.findings).toEqual([]);
		expect(result.blobs).toBeGreaterThanOrEqual(1);
	});

	it("rejects a directory that is not a git repository", async () => {
		await expect(scanHistory(fx.home)).rejects.toThrow();
	});

	it("writes a 0600 report without the token, outside the repo", async () => {
		commitFile(fx.repoDir, "a.txt", `T=${ghToken}\n`, "add");
		const result = await scanHistory(fx.repoDir);
		const file = writeHistoryReport(result, fx.repoDir);
		expect(file.startsWith(path.join(fx.home, "state", "ai-sync", "reports"))).toBe(true);
		expect(path.basename(file)).toMatch(/^secret-history-.*\.json$/);
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		const text = fs.readFileSync(file, "utf8");
		expect(text).not.toContain(ghToken);
		expect(JSON.parse(text).findings).toHaveLength(1);
	});

	it("refuses to write the report inside the sync repo", () => {
		process.env.XDG_STATE_HOME = path.join(fx.repoDir, "state");
		expect(() => writeHistoryReport({ findings: [], blobs: 0, skipped: 0 }, fx.repoDir)).toThrow(
			/inside the sync repo/,
		);
	});
});

describe("handleScanHistory", () => {
	it("prints a summary, writes the report, sets exit code 1 on findings", async () => {
		const { handleScanHistory } = await import("../../../src/cli/commands/secrets.js");
		const fx = await createSyncFixture();
		const prevState = process.env.XDG_STATE_HOME;
		const prevHome = process.env.HOME;
		process.env.HOME = fx.home;
		process.env.XDG_STATE_HOME = path.join(fx.home, "state");
		const logs: string[] = [];
		const orig = console.log;
		console.log = (...a: unknown[]) => void logs.push(a.join(" "));
		try {
			commitFile(fx.repoDir, "a.txt", `T=${ghToken}\n`, "add");
			await handleScanHistory({ json: false }, fx.repoDir);
			expect(process.exitCode).toBe(1);
			expect(logs.join("\n")).toContain("1 finding(s)");
			expect(logs.join("\n")).not.toContain(ghToken);
			logs.length = 0;
			await handleScanHistory({ json: true }, fx.repoDir);
			expect(JSON.parse(logs.join("\n")).findings).toHaveLength(1);
			process.exitCode = 0;
			await handleScanHistory({ json: false }, fx.home);
			expect(process.exitCode).toBe(2);
		} finally {
			console.log = orig;
			process.exitCode = 0;
			process.env.HOME = prevHome;
			if (prevState === undefined) delete process.env.XDG_STATE_HOME;
			else process.env.XDG_STATE_HOME = prevState;
			await fx.cleanup();
		}
	});
});
