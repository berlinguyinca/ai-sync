import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	handlePolicyApply,
	handlePolicyDiff,
	handlePolicyImport,
	registerPolicyCommand,
} from "../../../src/cli/commands/policy.js";
import { setEnabledEnvironments } from "../../../src/core/env-config.js";
import { diffExitCode } from "../../../src/core/policy/diff.js";
import { HARNESS_RENDERERS } from "../../../src/core/policy/harness/index.js";
import { HarnessId } from "../../../src/core/policy/schema.js";
import {
	getClaudeDir,
	getCodexConfigDir,
	getOpenCodeConfigDir,
	getPiConfigDir,
} from "../../../src/platform/paths.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const dirs = () => [getClaudeDir(), getCodexConfigDir(), getOpenCodeConfigDir(), getPiConfigDir()];
const claudeSettings = () => path.join(getClaudeDir(), "settings.json");
const codexConfig = () => path.join(getCodexConfigDir(), "config.toml");
const openCodeConfig = () => path.join(getOpenCodeConfigDir(), "opencode.json");
const piFloor = () => path.join(getPiConfigDir(), "extensions", "ai-sync-deny-floor.ts");
const readJson = async (f: string) => JSON.parse(await fs.readFile(f, "utf8"));

let fx: SyncFixture;
let savedExit: typeof process.exitCode;
let lines: string[];
let installDir: string;
let savedInstall: string | undefined;

async function runCli(...args: string[]): Promise<void> {
	const program = new Command();
	program.exitOverride();
	registerPolicyCommand(program, {
		out: (l) => void lines.push(l),
		err: (l) => void lines.push(l),
		lockTimeoutMs: 50,
	});
	await program.parseAsync(["policy", ...args], { from: "user" });
}

async function floorItems(): Promise<{ harness: string; status: string; reason?: string }[]> {
	lines = [];
	await runCli("diff", "--json", "--repo", fx.repoDir);
	const report = JSON.parse(lines.join("\n")) as {
		items: { harness: string; path: string; status: string; reason?: string }[];
	};
	return report.items.filter((i) => i.path === "floor-enforced");
}

beforeEach(async () => {
	fx = await createSyncFixture();
	installDir = await fs.mkdtemp(path.join(os.tmpdir(), "perm-integration-"));
	savedInstall = process.env.AI_SYNC_INSTALL_DIR;
	process.env.AI_SYNC_INSTALL_DIR = installDir;
	await fs.writeFile(
		path.join(installDir, ".environments.json"),
		'["claude","codex","opencode","pi"]',
	);
	for (const d of dirs()) await fs.mkdir(d, { recursive: true });
	await fs.mkdir(path.join(fx.repoDir, "policy"), { recursive: true });
	savedExit = process.exitCode;
	process.exitCode = undefined;
	lines = [];
});

afterEach(async () => {
	process.exitCode = savedExit;
	if (savedInstall === undefined) delete process.env.AI_SYNC_INSTALL_DIR;
	else process.env.AI_SYNC_INSTALL_DIR = savedInstall;
	await fs.rm(installDir, { recursive: true, force: true });
	for (const d of dirs()) await fs.rm(d, { recursive: true, force: true });
	await fx.cleanup();
});

describe("permission renderers wired into policy diff / apply", () => {
	it("registers a renderer for every harness", () => {
		for (const h of HarnessId.options) expect(HARNESS_RENDERERS[h].length).toBeGreaterThan(0);
	});

	it("apply then diff --json lists 4 in-sync floor-enforced items and exits 0", async () => {
		await runCli("apply", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(0);
		const items = await floorItems();
		expect(items.map((i) => i.harness).sort()).toEqual(["claude", "codex", "opencode", "pi"]);
		expect(items.every((i) => i.status === "in-sync")).toBe(true);
		expect(process.exitCode).toBe(0);
		await expect(fs.stat(piFloor())).resolves.toBeTruthy();
	});

	it("is not in sync before apply", async () => {
		const items = await floorItems();
		expect(items.every((i) => i.status === "differs")).toBe(true);
		expect(process.exitCode).toBe(1);
	});

	it("removing the Claude PreToolUse entry makes claude differ and diff exit 1", async () => {
		await runCli("apply", "--repo", fx.repoDir);
		const settings = await readJson(claudeSettings());
		delete settings.hooks.PreToolUse;
		await fs.writeFile(claudeSettings(), JSON.stringify(settings));
		const items = await floorItems();
		const byHarness = Object.fromEntries(items.map((i) => [i.harness, i]));
		expect(byHarness.claude?.status).toBe("differs");
		expect(byHarness.claude?.reason).toContain("settings.json");
		expect(byHarness.codex?.status).toBe("in-sync");
		expect(process.exitCode).toBe(1);
	});

	it("keeps foreign keys: Claude model and other hooks, OpenCode provider, Codex model", async () => {
		await fs.writeFile(
			claudeSettings(),
			JSON.stringify({
				model: "opus",
				hooks: { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "mine" }] }] },
			}),
		);
		await fs.writeFile(openCodeConfig(), JSON.stringify({ provider: { x: { name: "keep" } } }));
		await fs.writeFile(codexConfig(), 'model = "gpt-keep"\n');
		await handlePolicyApply({ repoDir: fx.repoDir });
		const claude = await readJson(claudeSettings());
		expect(claude.model).toBe("opus");
		expect(JSON.stringify(claude.hooks.PreToolUse)).toContain("mine");
		expect(JSON.stringify(claude.hooks.PreToolUse)).toContain("deny-floor");
		expect(claude.permissions.defaultMode).toBe("bypassPermissions");
		expect((await readJson(openCodeConfig())).provider).toEqual({ x: { name: "keep" } });
		expect(await fs.readFile(codexConfig(), "utf8")).toContain('model = "gpt-keep"');
		expect(await fs.readFile(codexConfig(), "utf8")).toContain('approval_policy = "never"');
	});

	it("dry-runs every file first: one unparseable config leaves all files untouched", async () => {
		await fs.writeFile(openCodeConfig(), "{ not json");
		await expect(handlePolicyApply({ repoDir: fx.repoDir })).rejects.toThrow();
		await expect(fs.stat(claudeSettings())).rejects.toThrow();
		await expect(fs.stat(piFloor())).rejects.toThrow();
		expect(await fs.readFile(openCodeConfig(), "utf8")).toBe("{ not json");
		await expect(fs.stat(path.join(getClaudeDir(), "CLAUDE.md"))).rejects.toThrow();
		await expect(fs.stat(path.join(getCodexConfigDir(), "AGENTS.md"))).rejects.toThrow();
		const items = await floorItems();
		expect(items.find((i) => i.harness === "opencode")?.status).toBe("differs");
	});

	it("reports a missing harness dir as skipped in diff and apply, never clean", async () => {
		setEnabledEnvironments(["claude", "codex", "opencode", "pi"]);
		await fs.rm(getPiConfigDir(), { recursive: true, force: true });
		const out = await handlePolicyApply({ repoDir: fx.repoDir });
		expect(out).toMatchObject({ kind: "applied", skipped: ["pi"] });
		const report = await handlePolicyDiff({ repoDir: fx.repoDir });
		const pi = report.items.find((i) => i.harness === "pi" && i.path === "floor-enforced");
		expect(pi).toMatchObject({ status: "skipped", reason: "harness config dir not found" });
		expect(diffExitCode(report)).toBe(0);
		lines = [];
		await runCli("apply", "--repo", fx.repoDir);
		expect(lines.join("\n")).toContain("skipped pi");
	});

	it("import writes the union allow list into permissions.yaml and keeps the deny floor", async () => {
		const prov = "provenance:\n      source: import:test\n      addedAt: 2026-01-01T00:00:00Z";
		await fs.writeFile(
			path.join(fx.repoDir, "policy", "permissions.yaml"),
			`posture: no-prompts\nallow: ["Bash(ls:*)"]\ndenyFloor:\n  - id: rm-root\n    kind: rm-root\n    pattern: rm -rf /\n    ${prov}\n`,
		);
		await fs.writeFile(
			claudeSettings(),
			JSON.stringify({ permissions: { allow: ["Bash(git status:*)"] } }),
		);
		const result = await handlePolicyImport({ repoDir: fx.repoDir });
		expect(result.permissions.denies).toEqual([]);
		const text = await fs.readFile(path.join(fx.repoDir, "policy", "permissions.yaml"), "utf8");
		expect(text).toContain("Bash(git status:*)");
		expect(text).toContain("Bash(ls:*)");
		expect(text).toContain("rm-root");
	});

	it("names floor kinds a harness cannot enforce in the floor-enforced reason", async () => {
		const prov = "provenance:\n      source: import:test\n      addedAt: 2026-01-01T00:00:00Z";
		await fs.writeFile(
			path.join(fx.repoDir, "policy", "permissions.yaml"),
			`posture: no-prompts\nallow: []\ndenyFloor:\n  - id: ssh\n    kind: ssh-destructive\n    pattern: ssh zfs destroy\n    ${prov}\n`,
		);
		await runCli("apply", "--repo", fx.repoDir);
		const codex = (await floorItems()).find((i) => i.harness === "codex");
		expect(codex?.reason).toContain("partial floor");
	});
});
