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
	await fs.writeFile(path.join(installDir, ".environments.json"), '["claude","codex"]');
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
		const { gitClient } = await import("../../src/git/client.js");
		const log = await gitClient(fx.repoDir).log();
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

describe("policy import symlink safety", () => {
	let outside: string;
	beforeEach(async () => {
		outside = await fs.mkdtemp(path.join(os.tmpdir(), "policy-outside-"));
	});
	afterEach(async () => {
		await fs.rm(outside, { recursive: true, force: true });
	});

	it("refuses a symlinked policy/rules and writes nothing outside", async () => {
		await fs.mkdir(path.join(fx.repoDir, "policy"), { recursive: true });
		await fs.symlink(outside, path.join(fx.repoDir, "policy", "rules"));
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		await runCli("import", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		expect(errs.join("")).toContain("symlink");
		expect(await fs.readdir(outside)).toEqual([]);
	});

	it("refuses a symlinked policy dir and writes nothing outside", async () => {
		await fs.symlink(outside, path.join(fx.repoDir, "policy"));
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		await runCli("import", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		expect(errs.join("")).toContain("symlink");
		expect(await fs.readdir(outside)).toEqual([]);
	});

	it("refuses to overwrite a symlinked rule file", async () => {
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		const first = await handlePolicyImport({ repoDir: fx.repoDir });
		const rule = path.join(fx.repoDir, "policy", "rules", `${first.merged[0]}.md`);
		const target = path.join(outside, "victim.md");
		const original = await fs.readFile(rule, "utf8");
		await fs.writeFile(target, original);
		await fs.rm(rule);
		await fs.symlink(target, rule);
		await fs.writeFile(codexFile(), "## Style\nBe terse.\n");
		await runCli("import", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		expect(errs.join("")).toContain("symlink");
		expect(await fs.readFile(target, "utf8")).toBe(original);
		expect(await fs.readdir(outside)).toEqual(["victim.md"]);
	});

	it("refuses a symlinked import-report.json", async () => {
		await fs.mkdir(path.join(fx.repoDir, "policy"), { recursive: true });
		const target = path.join(outside, "report.json");
		await fs.writeFile(target, "keep");
		await fs.symlink(target, path.join(fx.repoDir, "policy", "import-report.json"));
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		await runCli("import", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		expect(await fs.readFile(target, "utf8")).toBe("keep");
	});

	it("fails when policy/rules is a file (non-ENOENT readdir error)", async () => {
		await fs.mkdir(path.join(fx.repoDir, "policy"), { recursive: true });
		await fs.writeFile(path.join(fx.repoDir, "policy", "rules"), "not a dir");
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		await runCli("import", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		expect(errs.join("")).toContain("Policy import failed");
	});

	it("prints unmapped sources in the summary", async () => {
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n\n@missing-include.md\n");
		await runCli("import", "--repo", fx.repoDir);
		expect(lines.join("\n")).toContain("unmapped: ");
		expect(lines.join("\n")).toContain("unresolved include");
	});
});

describe("policy import never clobbers other rules", () => {
	const rulesDir = () => path.join(fx.repoDir, "policy", "rules");

	it("writes to a separate file when <id>.md holds a different id", async () => {
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		const first = await handlePolicyImport({ repoDir: fx.repoDir });
		const id = first.merged[0] as string;
		const keep = `---\nid: keep-me\nharnesses: [all]\nprovenance:\n  source: import:claude\n  addedAt: 2026-01-01T00:00:00Z\n---\nUser rule.\n`;
		await fs.writeFile(path.join(rulesDir(), `${id}.md`), keep);
		const second = await handlePolicyImport({ repoDir: fx.repoDir });
		expect(second.merged).toContain(id);
		expect(await fs.readFile(path.join(rulesDir(), `${id}.md`), "utf8")).toBe(keep);
		const moved = await fs.readFile(path.join(rulesDir(), `${id}-2.md`), "utf8");
		expect(moved).toContain(`id: ${id}`);
		const third = await handlePolicyImport({ repoDir: fx.repoDir });
		expect(third.merged).toEqual([]);
		expect(await fs.readFile(path.join(rulesDir(), `${id}.md`), "utf8")).toBe(keep);
	});

	it("leaves a file without frontmatter or id byte-identical", async () => {
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		const first = await handlePolicyImport({ repoDir: fx.repoDir });
		const id = first.merged[0] as string;
		const notes = "just some notes, no frontmatter\n";
		await fs.writeFile(path.join(rulesDir(), `${id}.md`), notes);
		await handlePolicyImport({ repoDir: fx.repoDir }).catch(() => undefined);
		expect(await fs.readFile(path.join(rulesDir(), `${id}.md`), "utf8")).toBe(notes);
	});

	it("removes the temp file when the write fails", async () => {
		await fs.mkdir(path.join(fx.repoDir, "policy", "import-report.json"), { recursive: true });
		await fs.writeFile(claudeFile(), "## Style\nBe terse.\n");
		await expect(handlePolicyImport({ repoDir: fx.repoDir })).rejects.toThrow();
		const left = (await fs.readdir(path.join(fx.repoDir, "policy"))).filter((n) =>
			n.endsWith(".tmp"),
		);
		expect(left).toEqual([]);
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
		await runCli("apply", "--repo", fx.repoDir);
		process.exitCode = undefined;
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
		expect(report.items.map((i) => i.path).sort()).toEqual(["AGENTS.md", "floor-enforced"]);
	});

	it("rejects an unknown harness with exit 1 and JSON stays clean", async () => {
		await runCli("diff", "--harness", "nope", "--json");
		expect(process.exitCode).toBe(1);
		expect(lines).toEqual([]);
		expect(errs.join("")).toContain("nope");
	});

	it("accepts a valid --harness through the CLI", async () => {
		await writeRule("style", "Be terse.");
		await runCli("diff", "--harness", "codex", "--repo", fx.repoDir);
		expect(lines.length).toBe(2);
		expect(lines.every((l) => l.includes("codex"))).toBe(true);
		expect(process.exitCode).toBe(1);
	});

	it("colours in-sync, differs and other statuses", async () => {
		await writeRule("style", "Be terse.");
		const block = "<!-- ai-sync:rule style -->\nBe terse.\n<!-- /ai-sync:rule -->\n";
		await fs.writeFile(claudeFile(), block);
		await runCli("diff", "--repo", fx.repoDir);
		expect(lines.join("\n")).toContain("in-sync");
		expect(lines.join("\n")).toMatch(/missing|differs/);
	});

	it("shows skipped (yellow status) when the harness config dir is missing", async () => {
		await writeRule("style", "Be terse.");
		await fs.rm(path.join(home(), ".codex"), { recursive: true, force: true });
		await runCli("diff", "--harness", "codex", "--repo", fx.repoDir);
		expect(lines.join("\n")).toContain("skipped");
		expect(process.exitCode).toBe(0);
	});

	it("reports no items and exits 0 when the repo has no policy", async () => {
		await runCli("diff", "--json", "--repo", fx.repoDir);
		expect(JSON.parse(lines[0] ?? "").items).toEqual([]);
		expect(process.exitCode).toBe(0);
	});

	it("reports an invalid policy on stderr with exit 1", async () => {
		const dir = path.join(fx.repoDir, "policy", "rules");
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, "bad.md"), "no frontmatter\n");
		await runCli("diff", "--json", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		expect(lines).toEqual([]);
		expect(errs.join("")).toContain("Invalid policy");
	});
});
