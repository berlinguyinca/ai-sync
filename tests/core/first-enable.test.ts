import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handlePull, registerPullCommand } from "../../src/cli/commands/pull.js";
import { handlePush } from "../../src/cli/commands/push.js";
import { tick } from "../../src/core/daemon/tick.js";
import { getEnabledEnvironments } from "../../src/core/env-config.js";
import { getEnvironmentById } from "../../src/core/environment.js";
import { firstEnable, readFirstEnabled } from "../../src/core/first-enable.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

const exec = promisify(execFile);
// Split so this test file itself never trips a scanner.
const TOKEN = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}`;

let fx: SyncFixture;
let saved: Record<string, string | undefined>;

async function remoteHead(): Promise<string> {
	return (await exec("git", ["rev-parse", "main"], { cwd: fx.remoteDir })).stdout.trim();
}

beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["claude", "codex"] });
	saved = {
		HOME: process.env.HOME,
		CODEX_HOME: process.env.CODEX_HOME,
		XDG_STATE_HOME: process.env.XDG_STATE_HOME,
		XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		AI_SYNC_INSTALL_DIR: process.env.AI_SYNC_INSTALL_DIR,
	};
	process.env.HOME = fx.home;
	process.env.CODEX_HOME = path.join(fx.home, ".codex");
	process.env.XDG_STATE_HOME = path.join(fx.home, ".state");
	process.env.XDG_CONFIG_HOME = path.join(fx.home, ".config");
	process.env.PI_CODING_AGENT_DIR = path.join(fx.home, ".pi", "agent");
	process.env.AI_SYNC_INSTALL_DIR = path.join(fx.home, "install");
	await fs.mkdir(process.env.AI_SYNC_INSTALL_DIR, { recursive: true });
	await enable("claude", "codex");
	// A v2 multi-environment repo, pushed to the remote.
	await fs.writeFile(path.join(fx.repoDir, ".sync-version"), "2\n");
	await exec("git", ["add", ".sync-version"], { cwd: fx.repoDir });
	await exec("git", ["commit", "-m", "v2"], { cwd: fx.repoDir });
	await exec("git", ["push", "origin", "main"], { cwd: fx.repoDir });
});

afterEach(async () => {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	await fx.cleanup();
});

async function enable(...ids: string[]): Promise<void> {
	await fs.writeFile(
		path.join(process.env.AI_SYNC_INSTALL_DIR as string, ".environments.json"),
		JSON.stringify(ids),
	);
}

async function remoteTree(): Promise<string> {
	return (await exec("git", ["ls-tree", "-r", "--name-only", "main"], { cwd: fx.remoteDir }))
		.stdout;
}

describe("installed but not enabled harnesses", () => {
	it("never publish their rules, permissions or MCP servers through policy", async () => {
		await enable("claude");
		const rule =
			"---\nid: style\nharnesses: [all]\nprovenance:\n  source: import:claude\n  addedAt: 2026-01-01T00:00:00Z\n---\nBe terse.\n";
		await fs.mkdir(path.join(fx.repoDir, "policy", "rules"), { recursive: true });
		await fs.writeFile(path.join(fx.repoDir, "policy", "rules", "style.md"), rule);
		const codexDir = path.join(fx.home, ".codex");
		await fs.mkdir(path.join(codexDir, "rules"), { recursive: true });
		await fs.writeFile(path.join(codexDir, "AGENTS.md"), "# Private\n\nprivatemarker rule\n");
		await fs.writeFile(
			path.join(codexDir, "config.toml"),
			'[mcp_servers.privatemarker]\ncommand = "privatemarker"\n',
		);
		await fs.writeFile(
			path.join(codexDir, "rules", "default.rules"),
			'prefix_rule(pattern=["privatemarker"], decision="allow")\n',
		);
		const published = () =>
			exec("git", ["grep", "-il", "privatemarker", "main"], { cwd: fx.remoteDir }).then(
				(r) => r.stdout,
				() => "",
			);

		expect((await tick({ repoDir: fx.repoDir })).kind).toBe("pushed");
		await tick({ repoDir: fx.repoDir });
		expect(await remoteTree()).toContain("policy/rules/style.md");
		expect(await published()).toBe("");
		expect(await fs.readFile(path.join(codexDir, "AGENTS.md"), "utf-8")).not.toContain("terse");

		// The same text is picked up once the tool is enabled, so the check above is meaningful.
		await enable("claude", "codex");
		await tick({ repoDir: fx.repoDir });
		const files = await published();
		expect(files).toContain("policy/rules/");
		expect(files).toContain("policy/mcp.yaml");
		expect(files).toContain("policy/permissions.yaml");
	});

	it("are neither enabled, pulled nor pushed", async () => {
		await enable("claude");
		await fs.writeFile(path.join(fx.home, ".codex", "config.toml"), 'model = "x"\n');
		expect(getEnabledEnvironments()).toEqual(["claude"]);

		await handlePull({ repoPath: fx.repoDir, noProvision: true });
		await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
		process.exitCode = undefined;

		const tree = await exec("git", ["ls-tree", "-r", "--name-only", "main"], { cwd: fx.remoteDir });
		expect(tree.stdout).not.toContain("codex/");
		expect(await readFirstEnabled({ syncRepoDir: fx.repoDir })).not.toContain("codex");
	});
});

const codex = () =>
	getEnvironmentById("codex") as NonNullable<ReturnType<typeof getEnvironmentById>>;

describe("firstEnable", () => {
	it("blocks on a planted token, leaves the remote unchanged and records nothing", async () => {
		await fs.writeFile(path.join(fx.home, ".codex", "config.toml"), `token = "${TOKEN}"\n`);
		const before = await remoteHead();
		const result = await firstEnable(codex(), { syncRepoDir: fx.repoDir });
		expect(result.kind).toBe("blocked");
		if (result.kind !== "blocked") return;
		expect(result.findings[0]?.path).toBe("codex/config.toml");
		expect(JSON.stringify(result)).not.toContain(TOKEN);
		expect(await remoteHead()).toBe(before);
		expect(await readFirstEnabled({ syncRepoDir: fx.repoDir })).toEqual([]);
	});

	it("pushes mirrored files, records the env and is a no-op afterwards", async () => {
		await fs.writeFile(path.join(fx.home, ".codex", "config.toml"), 'model = "x"\n');
		const before = await remoteHead();
		const result = await firstEnable(codex(), { syncRepoDir: fx.repoDir });
		expect(result.kind).toBe("pushed");
		expect(await remoteHead()).not.toBe(before);
		expect(await readFirstEnabled({ syncRepoDir: fx.repoDir })).toEqual(["codex"]);
		expect(await firstEnable(codex(), { syncRepoDir: fx.repoDir })).toEqual({
			kind: "already-enabled",
			pushed: 0,
		});
	});

	it("defers on a v1 repo, where syncPush would mirror claude only", async () => {
		await exec("git", ["rm", "-q", ".sync-version"], { cwd: fx.repoDir });
		await exec("git", ["commit", "-m", "v1"], { cwd: fx.repoDir });
		await fs.writeFile(path.join(fx.home, ".codex", "config.toml"), 'model = "x"\n');
		const result = await firstEnable(codex(), { syncRepoDir: fx.repoDir });
		expect(result.kind).toBe("deferred");
	});

	it("defers (no push) when the remote is ahead, so a pull can run first", async () => {
		const other = path.join(fx.home, "..", "other");
		await exec("git", ["clone", fx.remoteDir, other]);
		await fs.writeFile(path.join(other, "x.txt"), "x\n");
		await exec("git", ["add", "x.txt"], { cwd: other });
		await exec("git", ["commit", "-m", "x"], { cwd: other });
		await exec("git", ["push", "origin", "main"], { cwd: other });
		await fs.writeFile(path.join(fx.home, ".codex", "config.toml"), 'model = "x"\n');
		const before = await remoteHead();
		const result = await firstEnable(codex(), { syncRepoDir: fx.repoDir });
		expect(result.kind).toBe("deferred");
		expect(await remoteHead()).toBe(before);
		expect(await readFirstEnabled({ syncRepoDir: fx.repoDir })).toEqual([]);
	});
});

describe("first enable with existing remote content for the env", () => {
	async function publishCodexFromOtherMachine(): Promise<void> {
		await fs.mkdir(path.join(fx.repoDir, "codex"), { recursive: true });
		await fs.writeFile(path.join(fx.repoDir, "codex", "hooks.json"), '{"from":"machine A"}\n');
		await exec("git", ["add", "codex/hooks.json"], { cwd: fx.repoDir });
		await exec("git", ["commit", "-m", "codex from A"], { cwd: fx.repoDir });
		await exec("git", ["push", "origin", "main"], { cwd: fx.repoDir });
		await fs.writeFile(path.join(fx.home, ".codex", "config.toml"), 'model = "x"\n');
	}
	it("pulls the content first, pushes nothing and records the env", async () => {
		await publishCodexFromOtherMachine();
		const before = await remoteHead();
		const result = await firstEnable(codex(), { syncRepoDir: fx.repoDir });
		expect(result.kind).toBe("pulled-first");
		expect(await remoteHead()).toBe(before);
		expect(await remoteTree()).toContain("codex/hooks.json");
		expect(await fs.readFile(path.join(fx.home, ".codex", "hooks.json"), "utf-8")).toContain(
			"machine A",
		);
		expect(await readFirstEnabled({ syncRepoDir: fx.repoDir })).toContain("codex");
	});

	it("is not blocked by a local secret, because nothing is pushed", async () => {
		await publishCodexFromOtherMachine();
		const cfg = path.join(fx.home, ".codex", "config.toml");
		await fs.writeFile(cfg, `token = "${TOKEN}"\n`);
		const before = await remoteHead();

		expect((await firstEnable(codex(), { syncRepoDir: fx.repoDir })).kind).toBe("pulled-first");
		expect(await remoteHead()).toBe(before);
		expect(await fs.readFile(cfg, "utf-8")).toContain(TOKEN);

		// The secret still never leaves the machine: push scans on its own.
		await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
		process.exitCode = undefined;
		expect(await remoteHead()).toBe(before);
	});

	it("is pulled on the first try when this clone is stale and a local secret exists", async () => {
		await publishCodexFromOtherMachine();
		await exec("git", ["reset", "-q", "--hard", "HEAD~1"], { cwd: fx.repoDir });
		await fs.writeFile(path.join(fx.home, ".codex", "config.toml"), `token = "${TOKEN}"\n`);
		const result = await handlePull({ repoPath: fx.repoDir, noProvision: true, env: "codex" });
		process.exitCode = undefined;
		expect(result.errors).toBeUndefined();
		expect(await fs.readFile(path.join(fx.home, ".codex", "hooks.json"), "utf-8")).toContain(
			"machine A",
		);
	});

	it("reports the backup and changes of its own pull", async () => {
		await publishCodexFromOtherMachine();
		const result = await handlePull({ repoPath: fx.repoDir, noProvision: true });
		process.exitCode = undefined;
		expect(await fs.readdir(path.join(result.backupDir, "codex"))).toContain("config.toml");
		expect(result.fileChanges.map((c) => c.path)).toEqual(["codex/hooks.json"]);
	});

	describe("after a disable", () => {
		const local = (p: string) => path.join(fx.home, `.${p}`);
		const readLocal = (p: string) => fs.readFile(local(p), "utf-8");
		const remoteFile = async (p: string): Promise<string> =>
			(await exec("git", ["show", `main:${p}`], { cwd: fx.remoteDir })).stdout;
		const write = async (root: string, p: string, content: string) => {
			await fs.mkdir(path.dirname(path.join(root, p)), { recursive: true });
			await fs.writeFile(path.join(root, p), content);
		};

		/**
		 * Claude and Codex were synced here, then Codex was disabled. Meanwhile machine A changed,
		 * added and deleted files of both.
		 */
		async function missUpdates(advanceClone: boolean): Promise<void> {
			await enable("claude", "codex");
			for (const p of ["claude/CLAUDE.md", "claude/agents/gone.md"]) {
				await write(fx.home, `.${p}`, "old\n");
			}
			await write(fx.home, ".codex/config.toml", 'model = "old"\n');
			await write(fx.home, ".codex/automations/gone.md", "old\n");
			await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
			expect(await remoteTree()).toContain("codex/automations/gone.md");
			expect(await remoteTree()).toContain("claude/agents/gone.md");
			await enable("claude");
			await handlePull({ repoPath: fx.repoDir, noProvision: true });
			expect(await readFirstEnabled({ syncRepoDir: fx.repoDir })).toEqual(["claude"]);

			const other = path.join(fx.home, "..", "machine-a");
			await exec("git", ["clone", fx.remoteDir, other]);
			await write(other, "claude/CLAUDE.md", "new\n");
			await write(other, "claude/agents/added.md", "machine A\n");
			await write(other, "codex/config.toml", 'model = "new"\n');
			await write(other, "codex/hooks.json", '{"from":"machine A"}\n');
			await exec("git", ["rm", "-q", "claude/agents/gone.md", "codex/automations/gone.md"], {
				cwd: other,
			});
			await exec("git", ["add", "-A"], { cwd: other });
			await exec("git", ["commit", "-m", "from A"], { cwd: other });
			await exec("git", ["push", "origin", "main"], { cwd: other });
			if (advanceClone) await handlePull({ repoPath: fx.repoDir, noProvision: true });
			await enable("claude", "codex");
		}

		it.each([
			["push", "already advanced", true],
			["push", "behind", false],
			["pull", "already advanced", true],
			["pull", "behind", false],
		])("%s with a clone that is %s keeps the other machine's work", async (cmd, _s, advance) => {
			await missUpdates(advance);
			if (cmd === "pull") await handlePull({ repoPath: fx.repoDir, noProvision: true });
			await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
			process.exitCode = undefined;

			for (const read of [remoteFile, readLocal]) {
				expect(await read("claude/CLAUDE.md")).toBe("new\n");
				expect(await read("claude/agents/added.md")).toBe("machine A\n");
				expect(await read("codex/config.toml")).toContain("new");
				expect(await read("codex/hooks.json")).toContain("machine A");
				await expect(read("claude/agents/gone.md")).rejects.toThrow();
				await expect(read("codex/automations/gone.md")).rejects.toThrow();
			}
			expect(await readFirstEnabled({ syncRepoDir: fx.repoDir })).toEqual(["claude", "codex"]);
		});

		it("saves local edits in the backup, keeps new files, and is a normal tool afterwards", async () => {
			await missUpdates(true);
			await write(fx.home, ".codex/config.toml", 'model = "mine"\n');
			await write(fx.home, ".codex/automations/mine.md", "mine\n");
			const { backupDir } = await handlePull({ repoPath: fx.repoDir, noProvision: true });
			expect(await fs.readFile(path.join(backupDir, "codex", "config.toml"), "utf-8")).toContain(
				"mine",
			);
			expect(await readLocal("codex/automations/mine.md")).toBe("mine\n");

			await write(fx.home, ".codex/config.toml", 'model = "edited"\n');
			await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
			process.exitCode = undefined;
			expect(await remoteFile("codex/config.toml")).toContain("edited");
		});

		it("stops the push when another tool was changed on both sides", async () => {
			await missUpdates(false);
			await write(fx.home, ".claude/CLAUDE.md", "mine\n");
			const before = await remoteHead();
			const result = await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
			process.exitCode = undefined;
			expect(result.errors?.conflicts).toContain("claude/CLAUDE.md");
			expect(await remoteHead()).toBe(before);
			expect(await readLocal("claude/CLAUDE.md")).toBe("mine\n");
		});

		it("reports that conflict on pull too", async () => {
			await missUpdates(false);
			await write(fx.home, ".claude/CLAUDE.md", "mine\n");
			const result = await handlePull({ repoPath: fx.repoDir, noProvision: true });
			process.exitCode = undefined;
			expect(result.conflicts?.map((c) => c.path)).toEqual(["claude/CLAUDE.md"]);
		});

		it("stops a background tick on that conflict", async () => {
			await missUpdates(false);
			await write(fx.home, ".claude/CLAUDE.md", "mine\n");
			const before = await remoteHead();
			for (let i = 0; i < 2; i++) {
				const result = await tick({ repoDir: fx.repoDir });
				expect(result).toEqual({ kind: "conflict", files: ["claude/CLAUDE.md"] });
			}
			expect(await remoteHead()).toBe(before);
		});

		it.each([
			["is pushed", 'model = "x"\n'],
			["is blocked by a secret", `token = "${TOKEN}"\n`],
		])("keeps another tool's conflict when the tool is gone from the repo and %s", async (_s, cfg) => {
			await missUpdates(false);
			const other = path.join(fx.home, "..", "machine-a");
			await exec("git", ["rm", "-rq", "codex"], { cwd: other });
			await exec("git", ["commit", "-m", "drop codex"], { cwd: other });
			await exec("git", ["push", "origin", "main"], { cwd: other });
			await write(fx.home, ".codex/config.toml", cfg);
			await write(fx.home, ".claude/CLAUDE.md", "mine\n");
			const result = await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
			process.exitCode = undefined;
			expect(result.errors?.conflicts).toContain("claude/CLAUDE.md");
			expect(await remoteFile("claude/CLAUDE.md")).toBe("new\n");
		});

		it("pull --force takes the repo's version, deletions included, and reports no conflict", async () => {
			await missUpdates(false);
			await write(fx.home, ".claude/CLAUDE.md", "mine\n");
			await write(fx.home, ".claude/agents/gone.md", "mine\n");
			const result = await handlePull({ repoPath: fx.repoDir, noProvision: true, force: true });
			process.exitCode = undefined;
			expect(result.conflicts).toBeUndefined();
			expect(await readLocal("claude/CLAUDE.md")).toBe("new\n");
			await expect(readLocal("claude/agents/gone.md")).rejects.toThrow();
		});

		it("pull --force --env keeps and reports the local changes of other tools", async () => {
			await missUpdates(false);
			await write(fx.home, ".claude/CLAUDE.md", "mine\n");
			const result = await handlePull({
				repoPath: fx.repoDir,
				noProvision: true,
				force: true,
				env: "codex",
			});
			process.exitCode = undefined;
			expect(result.conflicts?.map((c) => c.path)).toEqual(["claude/CLAUDE.md"]);
			expect(await readLocal("claude/CLAUDE.md")).toBe("mine\n");
			expect(await readLocal("codex/config.toml")).toContain("new");
		});

		it("the push command does not call a conflict up to date", async () => {
			await missUpdates(false);
			await write(fx.home, ".claude/CLAUDE.md", "mine\n");
			const cli = path.resolve("dist/cli.js");
			const args = [cli, "push", "--repo-path", fx.repoDir, "--no-update-check"];
			const { stdout, stderr, code } = await exec("node", args).then(
				(r) => ({ ...r, code: 0 }),
				(e: { stdout: string; stderr: string; code: number }) => e,
			);
			expect(code).toBe(1);
			expect(stderr).toContain("claude/CLAUDE.md");
			expect(stderr).toContain("Nothing pushed");
			expect(stdout).not.toContain("already up to date");
		});

		it.each([
			["push"],
			["tick"],
		])("%s keeps the files of a tool enabled for the first time", async (cmd) => {
			await missUpdates(false);
			const other = path.join(fx.home, "..", "machine-a");
			await write(other, "opencode/agents/added.md", "machine A\n");
			await write(other, "opencode/opencode.json", '{"from":"machine A"}\n');
			await exec("git", ["add", "-A"], { cwd: other });
			await exec("git", ["commit", "-m", "opencode from A"], { cwd: other });
			await exec("git", ["push", "origin", "main"], { cwd: other });
			await write(fx.home, ".config/opencode/opencode.json", '{"from":"here"}\n');
			await enable("claude", "opencode", "codex");

			if (cmd === "push") await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
			else await tick({ repoDir: fx.repoDir });
			process.exitCode = undefined;
			expect(await remoteFile("opencode/agents/added.md")).toBe("machine A\n");
			expect(await readLocal("config/opencode/agents/added.md")).toBe("machine A\n");
		});

		it("pull --env reports what it changed elsewhere when the tool itself is blocked", async () => {
			await missUpdates(false);
			const other = path.join(fx.home, "..", "machine-a");
			await exec("git", ["rm", "-rq", "codex"], { cwd: other });
			await exec("git", ["commit", "-m", "drop codex"], { cwd: other });
			await exec("git", ["push", "origin", "main"], { cwd: other });
			await write(fx.home, ".codex/config.toml", `token = "${TOKEN}"\n`);
			await write(fx.home, ".claude/CLAUDE.md", "mine\n");
			const result = await handlePull({ repoPath: fx.repoDir, noProvision: true, env: "codex" });
			process.exitCode = undefined;
			expect(result.errors).toHaveProperty("first-enable:codex");
			expect(result.conflicts?.map((c) => c.path)).toEqual(["claude/CLAUDE.md"]);
			expect(result.fileChanges.map((c) => c.path)).toContain("claude/agents/added.md");
			expect(result.backupDir).not.toBe("");
		});

		it("still catches up when the recorded commit no longer exists", async () => {
			await missUpdates(true);
			const file = path.join(process.env.XDG_STATE_HOME as string, "ai-sync", "first-enable.json");
			const state = JSON.parse(await fs.readFile(file, "utf-8"));
			expect(state.disabled.codex).toMatch(/^[0-9a-f]{40}$/);
			state.disabled.codex = "0".repeat(40);
			await fs.writeFile(file, JSON.stringify(state));
			await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
			process.exitCode = undefined;
			expect(await remoteFile("codex/config.toml")).toContain("new");
		});

		it("is scanned and pushed when the repo has no files for it", async () => {
			await missUpdates(true);
			await exec("git", ["rm", "-rq", "codex"], { cwd: fx.repoDir });
			await exec("git", ["commit", "-m", "drop codex"], { cwd: fx.repoDir });
			await exec("git", ["push", "origin", "main"], { cwd: fx.repoDir });
			await handlePull({ repoPath: fx.repoDir, noProvision: true });
			process.exitCode = undefined;
			expect(await remoteFile("codex/config.toml")).toContain("old");
		});
	});

	it("push never prunes another machine's content for a newly enabled env", async () => {
		await publishCodexFromOtherMachine();
		await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
		process.exitCode = undefined;
		expect(await remoteTree()).toContain("codex/hooks.json");
	});
});

describe("first enable with a custom claudeDir", () => {
	const claude = () =>
		getEnvironmentById("claude") as NonNullable<ReturnType<typeof getEnvironmentById>>;

	async function publishClaude(): Promise<void> {
		await fs.mkdir(path.join(fx.repoDir, "claude"), { recursive: true });
		await fs.writeFile(path.join(fx.repoDir, "claude", "CLAUDE.md"), "remote claude\n");
		await exec("git", ["add", "claude/CLAUDE.md"], { cwd: fx.repoDir });
		await exec("git", ["commit", "-m", "claude"], { cwd: fx.repoDir });
		await exec("git", ["push", "origin", "main"], { cwd: fx.repoDir });
	}

	// v2 pulls write to each environment's own config dir; claudeDir only reaches syncPull's
	// legacy (v1) path, so the observable contract is that it is accepted and the pull completes.
	it("accepts a custom claudeDir and pulls existing claude content", async () => {
		await publishClaude();
		const custom = path.join(fx.home, "custom-claude");
		await fs.mkdir(custom, { recursive: true });
		const result = await firstEnable(claude(), { syncRepoDir: fx.repoDir, claudeDir: custom });
		expect(result.kind).toBe("pulled-first");
		expect(await readFirstEnabled({ syncRepoDir: fx.repoDir })).toContain("claude");
	});

	it("handlePull with --claude-dir completes the first-enable gate", async () => {
		await publishClaude();
		const custom = path.join(fx.home, "custom-claude");
		await fs.mkdir(custom, { recursive: true });
		const result = await handlePull({ repoPath: fx.repoDir, noProvision: true, claudeDir: custom });
		process.exitCode = undefined;
		expect(result.errors?.["first-enable:claude"]).toBeUndefined();
		expect(await readFirstEnabled({ syncRepoDir: fx.repoDir })).toContain("claude");
	});
});

describe("first-enable.json writes", () => {
	it("replaces the state file by rename: mode 600, no temp file left", async () => {
		const stateFile = path.join(fx.home, "state", "first-enable.json");
		await fs.writeFile(path.join(fx.home, ".codex", "config.toml"), 'model = "x"\n');
		await firstEnable(codex(), { syncRepoDir: fx.repoDir, stateFile });
		expect(await readFirstEnabled({ syncRepoDir: fx.repoDir, stateFile })).toEqual(["codex"]);
		expect((await fs.stat(stateFile)).mode & 0o777).toBe(0o600);
		expect(await fs.readdir(path.dirname(stateFile))).toEqual(["first-enable.json"]);
	});
});

describe("handlePull first-enable ordering", () => {
	it("leaves a blocked env untouched and reports findings without values", async () => {
		const cfg = path.join(fx.home, ".codex", "config.toml");
		await fs.writeFile(cfg, `token = "${TOKEN}"\n`);
		const before = await remoteHead();
		const result = await handlePull({ repoPath: fx.repoDir, noProvision: true });
		process.exitCode = undefined;
		expect(result.errors?.["first-enable:codex"]).toContain("config.toml");
		expect(JSON.stringify(result)).not.toContain(TOKEN);
		expect(await fs.readFile(cfg, "utf-8")).toContain(TOKEN);
		expect(await remoteHead()).toBe(before);
	});

	it("does not fall back to the legacy pull when --env names a blocked env", async () => {
		await fs.writeFile(path.join(fx.home, ".codex", "config.toml"), `token = "${TOKEN}"\n`);
		const result = await handlePull({ repoPath: fx.repoDir, noProvision: true, env: "codex" });
		process.exitCode = undefined;
		expect(result.filesApplied).toBe(0);
		expect(result.errors?.["first-enable:codex"]).toBeDefined();
	});

	it("does not pull claude content when --env names a blocked env", async () => {
		await fs.mkdir(path.join(fx.repoDir, "claude"), { recursive: true });
		await fs.writeFile(path.join(fx.repoDir, "claude", "CLAUDE.md"), "remote claude\n");
		await exec("git", ["add", "claude/CLAUDE.md"], { cwd: fx.repoDir });
		await exec("git", ["commit", "-m", "claude"], { cwd: fx.repoDir });
		await exec("git", ["push", "origin", "main"], { cwd: fx.repoDir });
		const cfg = path.join(fx.home, ".codex", "config.toml");
		await fs.writeFile(cfg, `token = "${TOKEN}"\n`);
		const before = await remoteHead();
		await handlePull({ repoPath: fx.repoDir, noProvision: true, env: "codex" });
		process.exitCode = undefined;
		await expect(fs.access(path.join(fx.home, ".claude", "CLAUDE.md"))).rejects.toThrow();
		expect(await remoteHead()).toBe(before);
		expect(await fs.readFile(cfg, "utf-8")).toContain(TOKEN);
	});

	it("says the env is not enabled for an unknown --env", async () => {
		const result = await handlePull({ repoPath: fx.repoDir, noProvision: true, env: "pi" });
		process.exitCode = undefined;
		expect(result.message).toContain("not enabled");
	});

	it("never falls back to a legacy pull when every env is blocked", async () => {
		await fs.rm(path.join(fx.home, ".claude"), { recursive: true });
		await fs.writeFile(path.join(fx.home, ".codex", "config.toml"), `token = "${TOKEN}"\n`);
		const result = await handlePull({ repoPath: fx.repoDir, noProvision: true });
		process.exitCode = undefined;
		expect(result.filesApplied).toBe(0);
		expect(result.errors?.["first-enable:codex"]).toBeDefined();
	});
});

describe("pull output when an environment is blocked", () => {
	it("says what was not synced instead of 'already up to date'", async () => {
		await fs.writeFile(path.join(fx.home, ".codex", "config.toml"), `token = "${TOKEN}"\n`);
		const lines: string[] = [];
		const { log, error } = console;
		console.log = console.error = (...a: unknown[]) => void lines.push(a.join(" "));
		try {
			const program = new Command();
			registerPullCommand(program);
			await program.parseAsync(["node", "t", "pull", "--no-provision", "--repo-path", fx.repoDir]);
		} finally {
			Object.assign(console, { log, error });
		}
		const code = process.exitCode;
		process.exitCode = undefined;
		expect(code).toBe(1);
		expect(lines.join("\n")).toContain("Pull incomplete, not synced: codex");
		expect(lines.join("\n")).not.toContain("already up to date");
	});
});
