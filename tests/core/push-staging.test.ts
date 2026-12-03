import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeEnvironment } from "../../src/core/environment.js";
import { GLOBAL_IGNORE_PATTERNS, isPathAllowed, isPathIgnored } from "../../src/core/manifest.js";
import { syncPush } from "../../src/core/sync-engine.js";
import { gitClient } from "../../src/git/client.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

const execFileAsync = promisify(execFile);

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

async function write(file: string, content = "x\n"): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
}

function opts() {
	return {
		syncRepoDir: fx.repoDir,
		environments: [env],
		homeDir: fx.home,
		skipDiscovery: true,
		noProvision: true,
	};
}

/** Paths in the remote's HEAD, inspected with real git. */
async function remotePaths(): Promise<string[]> {
	const { stdout } = await execFileAsync("git", ["ls-tree", "-r", "--name-only", "main"], {
		cwd: fx.remoteDir,
	});
	return stdout.split("\n").filter(Boolean);
}

async function setVersion2(): Promise<void> {
	await write(path.join(fx.repoDir, ".sync-version"), "2\n");
	const git = gitClient(fx.repoDir);
	await git.add(".sync-version");
	await git.commit("v2");
	await git.push("origin", "main");
}

async function writeSyncConfig(json: string): Promise<void> {
	await write(path.join(fx.repoDir, "tools", "sync-config.json"), json);
	const git = gitClient(fx.repoDir);
	await git.add("tools/sync-config.json");
	await git.commit("config");
	await git.push("origin", "main");
}

beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["claude"] });
	claudeDir = path.join(fx.home, ".claude");
	env = new FixtureClaudeEnv(claudeDir);
	await setVersion2();
});

afterEach(async () => {
	await fx.cleanup();
});

describe("global node_modules ignore", () => {
	it("ignores node_modules at any depth, even with custom ignore lists", () => {
		expect(GLOBAL_IGNORE_PATTERNS).toContain("node_modules");
		expect(isPathIgnored("node_modules/a.js", [])).toBe(true);
		expect(isPathIgnored("plugins/cache/p/node_modules/a/b.js", [])).toBe(true);
		expect(isPathIgnored("skills/x/SKILL.md", [])).toBe(false);
		expect(isPathAllowed("skills/x/node_modules/y.js", ["skills/"], [], [])).toBe(false);
		expect(isPathAllowed("skills/x/y.js", ["skills/"], [], [])).toBe(true);
	});
});

describe("syncPush staging", () => {
	it("commits neither node_modules nor plugins when plugins is false", async () => {
		await writeSyncConfig('{"plugins": false}\n');
		await write(path.join(claudeDir, "CLAUDE.md"), "# rules\n");
		await write(path.join(claudeDir, "skills", "s", "SKILL.md"));
		await write(path.join(claudeDir, "skills", "s", "node_modules", "dep", "index.js"));
		await write(path.join(claudeDir, "plugins", "installed_plugins.json"), "{}\n");
		await write(path.join(claudeDir, "plugins", "cache", "p", "node_modules", "d.js"));

		const result = await syncPush(opts());
		expect(result.pushed).toBe(true);

		const paths = await remotePaths();
		expect(paths).toContain("claude/CLAUDE.md");
		expect(paths).toContain("claude/skills/s/SKILL.md");
		expect(paths.filter((p) => p.includes("node_modules"))).toEqual([]);
		expect(paths.filter((p) => p.includes("plugins/"))).toEqual([]);
	});

	it("does not stage a node_modules or disallowed plugin file placed straight in the repo", async () => {
		await writeSyncConfig('{"plugins": false}\n');
		await write(path.join(claudeDir, "CLAUDE.md"), "# rules\n");
		await write(path.join(fx.repoDir, "claude", "plugins", "installed_plugins.json"), "{}\n");
		await write(path.join(fx.repoDir, "claude", "skills", "s", "node_modules", "m.js"));
		await write(path.join(fx.repoDir, "tools", "extra.json"), "{}\n");

		await syncPush(opts());

		const paths = await remotePaths();
		expect(paths).toContain("tools/extra.json");
		expect(paths.filter((p) => p.includes("node_modules"))).toEqual([]);
		expect(paths.filter((p) => p.includes("plugins/"))).toEqual([]);
	});

	it("keeps allowlisted plugin files when plugins is enabled", async () => {
		await write(path.join(claudeDir, "plugins", "installed_plugins.json"), "{}\n");
		await write(path.join(claudeDir, "plugins", "cache", "p", "node_modules", "d.js"));
		await write(path.join(claudeDir, "plugins", "cache", "p", "plugin.json"), "{}\n");

		await syncPush(opts());

		const paths = await remotePaths();
		expect(paths).toContain("claude/plugins/installed_plugins.json");
		expect(paths).toContain("claude/plugins/cache/p/plugin.json");
		expect(paths.filter((p) => p.includes("node_modules"))).toEqual([]);
	});

	it("untracks committed node_modules with git rm --cached and leaves files on disk", async () => {
		const git = gitClient(fx.repoDir);
		const tracked = path.join(fx.repoDir, "claude", "skills", "s", "node_modules", "dep", "i.js");
		const topLevel = path.join(fx.repoDir, "node_modules", "top.js");
		await write(tracked, "tracked\n");
		await write(topLevel, "top\n");
		await write(path.join(fx.repoDir, "claude", "skills", "s", "SKILL.md"));
		await git.add([
			"claude/skills/s/node_modules/dep/i.js",
			"node_modules/top.js",
			"claude/skills/s/SKILL.md",
		]);
		await git.commit("legacy node_modules");
		await git.push("origin", "main");
		expect((await remotePaths()).filter((p) => p.includes("node_modules"))).toHaveLength(2);

		await write(path.join(claudeDir, "skills", "s", "SKILL.md"));
		const result = await syncPush(opts());
		expect(result.pushed).toBe(true);

		const paths = await remotePaths();
		expect(paths.filter((p) => p.includes("node_modules"))).toEqual([]);
		expect(paths).toContain("claude/skills/s/SKILL.md");
		expect(await fs.readFile(tracked, "utf-8")).toBe("tracked\n");
		expect(await fs.readFile(topLevel, "utf-8")).toBe("top\n");
		expect(await git.raw(["ls-files", "--", "*node_modules*"])).toBe("");
	});

	it("untracks node_modules even when nothing else changed", async () => {
		const git = gitClient(fx.repoDir);
		const file = path.join(fx.repoDir, "claude", "skills", "s", "node_modules", "i.js");
		await write(file, "keep\n");
		await git.add("claude/skills/s/node_modules/i.js");
		await git.commit("legacy");
		await git.push("origin", "main");

		const result = await syncPush(opts());

		expect(result.pushed).toBe(true);
		expect((await remotePaths()).filter((p) => p.includes("node_modules"))).toEqual([]);
		expect(await fs.readFile(file, "utf-8")).toBe("keep\n");
	});

	it("reports no changes when only ignored files exist in the repo", async () => {
		await write(path.join(fx.repoDir, "claude", "skills", "s", "node_modules", "i.js"));

		const result = await syncPush(opts());

		expect(result.pushed).toBe(false);
		expect(result.message).toBe("No changes to push");
		expect((await remotePaths()).filter((p) => p.includes("node_modules"))).toEqual([]);
	});

	it("pushes an earlier local commit even when nothing new is stageable", async () => {
		const git = gitClient(fx.repoDir);
		await write(path.join(fx.repoDir, "tools", "a.json"), "{}\n");
		await git.add("tools/a.json");
		await git.commit("local only");
		await write(path.join(fx.repoDir, "claude", "skills", "s", "node_modules", "i.js"));

		const result = await syncPush(opts());

		expect(result.pushed).toBe(true);
		expect(await remotePaths()).toContain("tools/a.json");
	});
});

describe("syncPush staging, v1 flat repo", () => {
	it("never stages plugins/ when plugins is false", async () => {
		await fs.rm(path.join(fx.repoDir, ".sync-version"));
		const git = gitClient(fx.repoDir);
		await git.add(".sync-version");
		await git.commit("back to v1");
		await git.push("origin", "main");
		await writeSyncConfig('{"plugins": false}\n');
		await write(path.join(claudeDir, "plugins", "installed_plugins.json"), "{}\n");
		await write(path.join(claudeDir, "CLAUDE.md"), "# r\n");
		await write(path.join(fx.repoDir, "plugins", "installed_plugins.json"), "{}\n");

		const originalHome = process.env.HOME;
		process.env.HOME = fx.home;
		try {
			await syncPush({ ...opts(), environments: [] });
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
		}

		const paths = await remotePaths();
		expect(paths).toContain("CLAUDE.md");
		expect(paths.filter((p) => p.startsWith("plugins/"))).toEqual([]);
	});
});
