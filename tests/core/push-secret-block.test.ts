import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeEnvironment } from "../../src/core/environment.js";
import { syncPush } from "../../src/core/sync-engine.js";
import { gitClient } from "../../src/git/client.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

const execFileAsync = promisify(execFile);

// Built from fragments so no literal credential-shaped string sits in the repo.
const ghToken = ["gh", "p_", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"].join("");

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

async function write(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
}

function opts(extra: { dryRun?: boolean } = {}) {
	return {
		syncRepoDir: fx.repoDir,
		environments: [env],
		homeDir: fx.home,
		skipDiscovery: true,
		noProvision: true,
		...extra,
	};
}

async function remoteHead(): Promise<string> {
	const { stdout } = await execFileAsync("git", ["rev-parse", "main"], { cwd: fx.remoteDir });
	return stdout.trim();
}

async function localHead(): Promise<string> {
	return (await gitClient(fx.repoDir).raw("rev-parse", "HEAD")).trim();
}

async function porcelain(): Promise<string> {
	return gitClient(fx.repoDir).raw("status", "--porcelain", "-uall");
}

beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["claude"] });
	claudeDir = path.join(fx.home, ".claude");
	env = new FixtureClaudeEnv(claudeDir);
	await write(path.join(fx.repoDir, ".sync-version"), "2\n");
	const git = gitClient(fx.repoDir);
	await git.add(".sync-version");
	await git.commit("v2");
	await git.push("origin", "main");
	await write(path.join(claudeDir, "CLAUDE.md"), "# rules\n");
	await syncPush(opts());
});

afterEach(async () => {
	await fx.cleanup();
});

describe("syncPush secret block", () => {
	it("blocks a planted token before commit and leaves remote and repo untouched", async () => {
		const remoteBefore = await remoteHead();
		const localBefore = await localHead();
		await write(path.join(claudeDir, "CLAUDE.md"), "# rules changed\n");
		await write(path.join(claudeDir, "settings.json"), `{\n  "token": "${ghToken}"\n}\n`);

		const result = await syncPush(opts());

		expect(result.pushed).toBe(false);
		expect(result.secretFindings).toEqual([
			{ path: "claude/settings.json", line: 2, ruleId: expect.stringMatching(/github/i) },
		]);
		expect(result.errors?.secrets).toContain("claude/settings.json:2");
		expect(await remoteHead()).toBe(remoteBefore);
		expect(await localHead()).toBe(localBefore);
		// Nothing written or staged in the sync repo: the whole push is aborted.
		expect(await porcelain()).toBe("");
		await expect(fs.access(path.join(fx.repoDir, "claude", "settings.json"))).rejects.toThrow();
		expect(await fs.readFile(path.join(fx.repoDir, "claude", "CLAUDE.md"), "utf8")).toBe(
			"# rules\n",
		);
		expect(JSON.stringify(result)).not.toContain(ghToken);
	});

	it("dry run reports the same findings and writes nothing", async () => {
		await write(path.join(claudeDir, "settings.json"), `{\n  "token": "${ghToken}"\n}\n`);
		const dry = await syncPush(opts({ dryRun: true }));
		expect(dry.dryRun).toBe(true);
		const real = await syncPush(opts());
		expect(dry.secretFindings).toHaveLength(1);
		expect(dry.secretFindings).toEqual(real.secretFindings);
		expect(JSON.stringify(dry)).not.toContain(ghToken);
		expect(await porcelain()).toBe("");
	});

	it("blocks an uncommitted repo copy identical to local (e.g. left by an interrupted push)", async () => {
		const body = `{\n  "token": "${ghToken}"\n}\n`;
		await write(path.join(claudeDir, "settings.json"), body);
		await write(path.join(fx.repoDir, "claude", "settings.json"), body);
		const remoteBefore = await remoteHead();
		const result = await syncPush(opts());
		expect(result.pushed).toBe(false);
		expect(result.secretFindings?.[0]?.path).toBe("claude/settings.json");
		expect(await remoteHead()).toBe(remoteBefore);
	});

	it("does not re-flag a file already committed and unchanged", async () => {
		const body = `{\n  "token": "${ghToken}"\n}\n`;
		await write(path.join(claudeDir, "settings.json"), body);
		await write(path.join(fx.repoDir, "claude", "settings.json"), body);
		const git = gitClient(fx.repoDir);
		await git.add("claude/settings.json");
		await git.commit("pre-existing (history scan is out of scope)");
		await write(path.join(claudeDir, "CLAUDE.md"), "# more\n");
		const result = await syncPush(opts());
		expect(result.secretFindings).toBeUndefined();
		expect(result.pushed).toBe(true);
	});

	it("reports binary files as not scanned instead of silently passing", async () => {
		await write(path.join(claudeDir, "CLAUDE.md"), "bin\u0000ary\n");
		const result = await syncPush(opts());
		expect(result.pushed).toBe(true);
		expect(result.secretScanSkipped).toEqual(["claude/CLAUDE.md"]);
	});

	it("honors the inline allow marker for a deliberate false positive", async () => {
		await write(path.join(claudeDir, "CLAUDE.md"), `token: ${ghToken}\n`);
		const blocked = await syncPush(opts({ dryRun: true }));
		const ruleId = blocked.secretFindings?.[0]?.ruleId;
		if (ruleId === undefined) throw new Error("expected a finding without the marker");
		await write(
			path.join(claudeDir, "CLAUDE.md"),
			`token: ${ghToken} # ai-sync:allow-secret ${ruleId}\n`,
		);
		const ok = await syncPush(opts());
		expect(ok.secretFindings).toBeUndefined();
		expect(ok.pushed).toBe(true);
	});

	it("blocks a secret in a hand-edited shared fragment before staging", async () => {
		const remoteBefore = await remoteHead();
		await write(path.join(fx.repoDir, "shared", "note.md"), `key: ${ghToken}\n`);
		const result = await syncPush(opts());
		expect(result.pushed).toBe(false);
		expect(result.secretFindings?.[0]?.path).toBe("shared/note.md");
		expect(await remoteHead()).toBe(remoteBefore);
		expect(await gitClient(fx.repoDir).raw("diff", "--cached", "--name-only")).toBe("");
		expect(JSON.stringify(result)).not.toContain(ghToken);
	});

	it("pushes normally when nothing is secret", async () => {
		const before = await remoteHead();
		await write(path.join(claudeDir, "CLAUDE.md"), "# fine\n");
		const result = await syncPush(opts());
		expect(result.pushed).toBe(true);
		expect(await remoteHead()).not.toBe(before);
	});
});
