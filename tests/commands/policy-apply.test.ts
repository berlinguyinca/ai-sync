import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handlePolicyApply, registerPolicyCommand } from "../../src/cli/commands/policy.js";
import { withSyncLock } from "../../src/core/lock.js";
import { applyPolicy } from "../../src/core/policy/apply.js";
import { loadPolicy } from "../../src/core/policy/load.js";
import { renderRules } from "../../src/core/policy/render-rules.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

const home = () => os.homedir();
const claudeFile = () => path.join(home(), ".claude", "CLAUDE.md");
const codexFile = () => path.join(home(), ".codex", "AGENTS.md");

let fx: SyncFixture;
let savedInstall: string | undefined;
let installDir: string;
let savedExit: typeof process.exitCode;
let lines: string[];
let errs: string[];
let warns: string[];
let origWarn: typeof console.warn;

async function runCli(...args: string[]): Promise<void> {
	const program = new Command();
	program.exitOverride();
	registerPolicyCommand(program, {
		out: (l) => void lines.push(l),
		err: (m) => void errs.push(m),
		lockTimeoutMs: 50,
	});
	await program.parseAsync(["policy", ...args], { from: "user" });
}

async function writeRule(id: string, body: string): Promise<void> {
	const dir = path.join(fx.repoDir, "policy", "rules");
	await fs.mkdir(dir, { recursive: true });
	const fm = `id: ${id}\nharnesses: [all]\nprovenance:\n  source: import:claude\n  addedAt: 2026-01-01T00:00:00Z\n`;
	await fs.writeFile(path.join(dir, `${id}.md`), `---\n${fm}---\n${body}\n`);
}

const read = (f: string) => fs.readFile(f, "utf8");

beforeEach(async () => {
	fx = await createSyncFixture();
	installDir = await fs.mkdtemp(path.join(os.tmpdir(), "policy-apply-"));
	savedInstall = process.env.AI_SYNC_INSTALL_DIR;
	process.env.AI_SYNC_INSTALL_DIR = installDir;
	await fs.mkdir(path.join(home(), ".claude"), { recursive: true });
	await fs.mkdir(path.join(home(), ".codex"), { recursive: true });
	savedExit = process.exitCode;
	process.exitCode = undefined;
	lines = [];
	errs = [];
	warns = [];
	origWarn = console.warn;
	console.warn = (m: string) => void warns.push(m);
});

afterEach(async () => {
	console.warn = origWarn;
	if (savedInstall === undefined) delete process.env.AI_SYNC_INSTALL_DIR;
	else process.env.AI_SYNC_INSTALL_DIR = savedInstall;
	process.exitCode = savedExit;
	await fs.rm(path.join(home(), ".claude"), { recursive: true, force: true });
	await fs.rm(path.join(home(), ".codex"), { recursive: true, force: true });
	await fs.rm(installDir, { recursive: true, force: true });
	await fx.cleanup();
});

describe("policy apply", () => {
	it("apply then diff exits 0 in a fresh fixture", async () => {
		await writeRule("style", "Be terse.");
		await runCli("apply", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(0);
		expect(await read(claudeFile())).toContain("<!-- ai-sync:rule style -->");
		expect(await read(codexFile())).toContain("Be terse.");
		await runCli("diff", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(0);
	});

	it("does not create a missing harness config dir", async () => {
		await fs.rm(path.join(home(), ".codex"), { recursive: true, force: true });
		await writeRule("style", "Be terse.");
		await handlePolicyApply({ repoDir: fx.repoDir });
		await expect(fs.stat(path.join(home(), ".codex"))).rejects.toThrow();
		await expect(read(claudeFile())).resolves.toContain("Be terse.");
	});

	it("a hand-added paragraph blocks apply (exit 1, byte-identical); removing it lets apply succeed", async () => {
		await writeRule("style", "Be terse.");
		await runCli("apply", "--repo", fx.repoDir);
		const clean = await read(codexFile());
		const hand = `${clean}\nMy own note about tabs.\n`;
		await fs.writeFile(codexFile(), hand);
		await writeRule("style", "Be very terse.");
		errs = [];
		await runCli("apply", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		expect(errs.join("\n")).toContain(codexFile());
		expect(errs.join("\n")).toContain("My own note about tabs.");
		expect(await read(codexFile())).toBe(hand);
		expect(await read(claudeFile())).toBe(clean); // nothing written anywhere
		await fs.writeFile(codexFile(), clean);
		await runCli("apply", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(0);
		expect(await read(codexFile())).toContain("Be very terse.");
	});

	it("text already in the policy (just imported) is not foreign; a stale block is", async () => {
		await writeRule("style", "Be terse.");
		await fs.writeFile(claudeFile(), "Be terse.\n");
		await handlePolicyApply({ repoDir: fx.repoDir });
		expect(process.exitCode).toBeUndefined();
		await fs.writeFile(
			codexFile(),
			"<!-- ai-sync:rule gone -->\nOld rule text.\n<!-- /ai-sync:rule -->\n",
		);
		const out = await handlePolicyApply({ repoDir: fx.repoDir });
		expect(out).toEqual({
			kind: "foreign",
			files: [{ path: codexFile(), firstLine: "Old rule text." }],
		});
	});

	it("a malformed marker file fails before any file is written", async () => {
		await writeRule("style", "Be terse.");
		await fs.writeFile(codexFile(), "<!-- ai-sync:rule style -->\nunterminated\n");
		await runCli("apply", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		await expect(fs.stat(claudeFile())).rejects.toThrow();
	});

	it("keeps user text outside blocks and backs up the previous file", async () => {
		await writeRule("style", "Be terse.");
		await runCli("apply", "--repo", fx.repoDir);
		await writeRule("style", "Be brief.");
		await runCli("apply", "--repo", fx.repoDir);
		expect(await read(claudeFile())).toContain("Be brief.");
		expect(lines.join("\n")).toContain("file");
	});

	it("exits 75 and changes nothing when the sync lock is busy", async () => {
		await writeRule("style", "Be terse.");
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
			await runCli("apply", "--repo", fx.repoDir);
			expect(process.exitCode).toBe(75);
			expect(warns.join("\n")).toContain("Policy apply");
			await expect(fs.stat(claudeFile())).rejects.toThrow();
		} finally {
			release();
			await holder;
		}
	});

	it("is a no-op without a policy directory", async () => {
		const out = await handlePolicyApply({ repoDir: fx.repoDir });
		expect(out).toEqual({ kind: "applied", changed: [] });
	});

	it("passes extra files' custom merge through to writeOwned", async () => {
		await writeRule("style", "Be terse.");
		const loaded = await loadPolicy(fx.repoDir);
		if (loaded.kind !== "loaded") throw new Error("expected policy");
		const rendered = [
			renderRules(loaded.policy, "claude", null, { home: home(), os: process.platform }),
		];
		const target = path.join(home(), ".claude", "settings.json");
		await fs.writeFile(target, '{"keep":1}\n');
		const backupRoot = path.join(
			process.env.XDG_STATE_HOME ?? path.join(home(), ".local", "state"),
			"ai-sync",
			"backups",
			"policy",
			"t1",
		);
		const out = await applyPolicy(loaded.policy, rendered, {
			dirs: {
				claude: path.join(home(), ".claude"),
				codex: path.join(home(), ".codex"),
				opencode: path.join(home(), ".config", "opencode"),
				pi: path.join(home(), ".pi", "agent"),
			},
			backupRoot,
			extraFiles: [
				{
					path: target,
					format: "json",
					owned: ["permissions"],
					next: { permissions: { allow: [] } },
					merge: (cur) =>
						`${JSON.stringify({ ...JSON.parse(cur ?? "{}"), permissions: { allow: ["custom-merge"] } })}\n`,
				},
			],
		});
		expect(out.kind).toBe("applied");
		expect(JSON.parse(await read(target))).toEqual({
			keep: 1,
			permissions: { allow: ["custom-merge"] },
		});
	});
});
