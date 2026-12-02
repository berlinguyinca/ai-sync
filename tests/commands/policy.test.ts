import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	handlePolicyDiff,
	handlePolicyImport,
	registerPolicyCommand,
} from "../../src/cli/commands/policy.js";
import { withSyncLock } from "../../src/core/lock.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

const home = () => os.homedir();
const claudeFile = () => path.join(home(), ".claude", "CLAUDE.md");
const codexFile = () => path.join(home(), ".codex", "AGENTS.md");

let fx: SyncFixture;
let installDir: string;
let savedInstall: string | undefined;
let savedExit: typeof process.exitCode;
let lines: string[];

const out = (line: string): void => void lines.push(line);

let errs: string[];

async function runCli(...args: string[]): Promise<void> {
	const program = new Command();
	program.exitOverride();
	registerPolicyCommand(program, {
		out,
		err: (m) => void errs.push(m),
		lockTimeoutMs: 50,
	});
	await program.parseAsync(["policy", ...args], { from: "user" });
}

async function writeRule(id: string, body: string, harnesses = "[all]"): Promise<void> {
	const dir = path.join(fx.repoDir, "policy", "rules");
	await fs.mkdir(dir, { recursive: true });
	const fm = `id: ${id}\nharnesses: ${harnesses}\nprovenance:\n  source: import:claude\n  addedAt: 2026-01-01T00:00:00Z\n`;
	await fs.writeFile(path.join(dir, `${id}.md`), `---\n${fm}---\n${body}\n`);
}

beforeEach(async () => {
	fx = await createSyncFixture();
	installDir = await fs.mkdtemp(path.join(os.tmpdir(), "policy-cmd-"));
	savedInstall = process.env.AI_SYNC_INSTALL_DIR;
	process.env.AI_SYNC_INSTALL_DIR = installDir;
	await fs.mkdir(path.join(home(), ".claude"), { recursive: true });
	await fs.mkdir(path.join(home(), ".codex"), { recursive: true });
	savedExit = process.exitCode;
	process.exitCode = undefined;
	lines = [];
	errs = [];
});

afterEach(async () => {
	if (savedInstall === undefined) delete process.env.AI_SYNC_INSTALL_DIR;
	else process.env.AI_SYNC_INSTALL_DIR = savedInstall;
	process.exitCode = savedExit;
	await fs.rm(path.join(home(), ".claude"), { recursive: true, force: true });
	await fs.rm(path.join(home(), ".codex"), { recursive: true, force: true });
	await fs.rm(path.join(home(), ".agent-rules"), { recursive: true, force: true });
	await fs.rm(installDir, { recursive: true, force: true });
	await fx.cleanup();
});

describe("policy import", () => {
	it("writes rule fragments and policy/import-report.json in the sync repo", async () => {
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		await fs.writeFile(codexFile(), "## Style\nBe terse.\n\n## Safety\nNo force push.\n");
		const report = await handlePolicyImport({ repoDir: fx.repoDir });
		expect(report.merged.length).toBe(2);
		const saved = JSON.parse(
			await fs.readFile(path.join(fx.repoDir, "policy", "import-report.json"), "utf8"),
		);
		expect(saved.merged).toEqual(report.merged);
		const files = await fs.readdir(path.join(fx.repoDir, "policy", "rules"));
		expect(files.sort()).toEqual(report.merged.map((id) => `${id}.md`).sort());
	});

	it("is idempotent and merges into an existing source", async () => {
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		await handlePolicyImport({ repoDir: fx.repoDir });
		await fs.writeFile(codexFile(), "## Style\nBe terse.\n");
		const second = await handlePolicyImport({ repoDir: fx.repoDir });
		expect(second.merged.length).toBe(1); // harness set grew
		const files = await fs.readdir(path.join(fx.repoDir, "policy", "rules"));
		expect(files.length).toBe(1);
		const third = await handlePolicyImport({ repoDir: fx.repoDir });
		expect(third.merged).toEqual([]);
	});

	it("reads ~/.agent-rules and writes nothing outside policy/", async () => {
		await fs.mkdir(path.join(home(), ".agent-rules"), { recursive: true });
		await fs.writeFile(path.join(home(), ".agent-rules", "AGENTS.md"), "## Global\nRule.\n");
		await handlePolicyImport({ repoDir: fx.repoDir });
		const top = (await fs.readdir(fx.repoDir)).filter((n) => n !== ".git").sort();
		expect(top).toEqual(["README.md", "policy"]);
		const rule = await fs.readdir(path.join(fx.repoDir, "policy", "rules"));
		const text = await fs.readFile(path.join(fx.repoDir, "policy", "rules", rule[0] ?? ""), "utf8");
		expect(text).toContain("import:agent-rules");
	});

	it("does not commit", async () => {
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		await handlePolicyImport({ repoDir: fx.repoDir });
		const { simpleGit } = await import("simple-git");
		const log = await simpleGit(fx.repoDir).log();
		expect(log.total).toBe(1);
	});

	it("fails with exit 75 when the sync lock is busy", async () => {
		// Hold the lock from a real second process-level queue entry: nested call is re-entrant,
		// so contend via a short timeout from an unrelated async chain instead.
		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		let acquired!: () => void;
		const ready = new Promise<void>((r) => {
			acquired = r;
		});
		const holder = withSyncLock(fx.repoDir, async () => {
			acquired();
			await held;
		});
		await ready;
		try {
			await runCli("import", "--repo", fx.repoDir);
			expect(process.exitCode).toBe(75);
		} finally {
			release();
			await holder;
		}
	});

	it("CLI import prints a summary and exits 0", async () => {
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		await runCli("import", "--repo", fx.repoDir);
		expect(process.exitCode ?? 0).toBe(0);
		expect(lines.join("\n")).toContain("1 fragment");
	});
});

describe("policy diff", () => {
	it("--json prints only parseable JSON with an items array", async () => {
		await writeRule("style", "Be terse.");
		await runCli("diff", "--json", "--repo", fx.repoDir);
		expect(lines.length).toBe(1);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: asserting no ANSI escapes
		expect(lines[0]).not.toMatch(/\u001b\[/);
		const parsed = JSON.parse(lines[0] ?? "");
		expect(Array.isArray(parsed.items)).toBe(true);
		expect(parsed.items.length).toBeGreaterThan(0);
		expect(process.exitCode).toBe(1); // claude/codex files are missing
	});

	it("exits 0 when disk matches and 1 after an edit to AGENTS.md", async () => {
		await writeRule("style", "Be terse.");
		await handlePolicyDiff({ repoDir: fx.repoDir });
		const block = "<!-- ai-sync:rule style -->\nBe terse.\n<!-- /ai-sync:rule -->\n";
		await fs.writeFile(claudeFile(), block);
		await fs.writeFile(codexFile(), block);
		await runCli("diff", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(0);
		await fs.writeFile(codexFile(), block.replace("terse", "verbose"));
		process.exitCode = undefined;
		await runCli("diff", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		expect(lines.join("\n")).toContain("differs");
	});

	it("--harness limits the report to that harness", async () => {
		await writeRule("style", "Be terse.");
		const report = await handlePolicyDiff({ repoDir: fx.repoDir, harness: "codex" });
		expect(report.items.every((i) => i.harness === "codex")).toBe(true);
		expect(report.items.length).toBe(1);
	});

	it("rejects an unknown harness with exit 2 and JSON stays clean", async () => {
		await runCli("diff", "--harness", "nope", "--json");
		expect(process.exitCode).toBe(2);
		expect(lines).toEqual([]);
		expect(errs.join("")).toContain("nope");
	});

	it("reports no items and exits 0 when the repo has no policy", async () => {
		await runCli("diff", "--json", "--repo", fx.repoDir);
		expect(JSON.parse(lines[0] ?? "").items).toEqual([]);
		expect(process.exitCode).toBe(0);
	});

	it("reports an invalid policy on stderr with exit 2", async () => {
		const dir = path.join(fx.repoDir, "policy", "rules");
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, "bad.md"), "no frontmatter\n");
		await runCli("diff", "--json", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(2);
		expect(lines).toEqual([]);
		expect(errs.join("")).toContain("Invalid policy");
	});
});
