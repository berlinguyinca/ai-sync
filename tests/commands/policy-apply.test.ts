import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handlePolicyApply, registerPolicyCommand } from "../../src/cli/commands/policy.js";
import { withSyncLock } from "../../src/core/lock.js";
import { applyPolicy } from "../../src/core/policy/apply.js";
import { defaultHarnessDirs } from "../../src/core/policy/diff.js";
import { loadPolicy } from "../../src/core/policy/load.js";
import { renderRules } from "../../src/core/policy/render-rules.js";
import { getStateDir } from "../../src/platform/paths.js";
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
	await fs.writeFile(path.join(installDir, ".environments.json"), '["claude","codex"]');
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
	await fs.rm(path.join(getStateDir(), "policy-ledger.json"), { force: true });
	await fs.rm(path.join(getStateDir(), "policy-reported.json"), { force: true });
	await fs.rm(path.join(home(), ".claude", "settings.json"), { force: true });
	await fx.cleanup();
});

describe("policy apply", () => {
	it("apply then diff exits 0 in a fresh fixture", async () => {
		await writeRule("style", "Be terse.");
		await runCli("apply", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(0);
		expect(await read(claudeFile())).toContain("<!-- ai-sync:rule style -->");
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

	it("a block edited on disk and in the policy blocks apply (exit 1, byte-identical); restoring it lets apply succeed", async () => {
		await writeRule("style", "Be terse.");
		await runCli("apply", "--repo", fx.repoDir);
		const clean = await read(codexFile());
		const hand = clean.replace("Be terse.", "Be curt.");
		await fs.writeFile(codexFile(), hand);
		await writeRule("style", "Be very terse.");
		errs = [];
		await runCli("apply", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		expect(errs.join("\n")).toContain(codexFile());
		expect(errs.join("\n")).toContain("edited");
		expect(await read(codexFile())).toBe(hand);
		expect(await read(claudeFile())).toBe(clean);
		await fs.writeFile(codexFile(), clean);
		await runCli("apply", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(0);
		expect(await read(codexFile())).toContain("Be very terse.");
		const backups = path.join(getStateDir(), "backups", "policy");
		expect((await fs.readdir(backups, { recursive: true })).length).toBeGreaterThan(0);
	});

	it("text already in the policy (just imported) is not foreign and is not ingested again", async () => {
		await writeRule("style", "Be terse.");
		await fs.writeFile(claudeFile(), "Be terse.\n");
		await handlePolicyApply({ repoDir: fx.repoDir });
		expect(await read(claudeFile())).toContain("<!-- ai-sync:rule style -->");
		await expect(fs.readdir(path.join(fx.repoDir, "policy", "rules"))).resolves.toEqual([
			"style.md",
		]);
	});

	it("a hand-added paragraph is ingested as a fragment and the CLI says so", async () => {
		await writeRule("style", "Be terse.");
		await fs.writeFile(codexFile(), "My own note about tabs.\n");
		await runCli("apply", "--repo", fx.repoDir);
		expect(errs).toEqual([]);
		expect(process.exitCode).toBe(0);
		expect(lines.join("\n")).toContain("Ingested: 1 added");
		expect(await read(codexFile())).toContain("My own note about tabs.");
	});

	it("a malformed marker file fails before any file is written", async () => {
		await writeRule("style", "Be terse.");
		await fs.writeFile(codexFile(), "<!-- ai-sync:rule style -->\nunterminated\n");
		await runCli("apply", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		await expect(fs.stat(claudeFile())).rejects.toThrow();
	});

	it("exits 75 and changes nothing when the sync lock is busy", async () => {
		await writeRule("style", "Be terse.");
		let release!: () => void;
		let holder!: Promise<void>;
		await new Promise<void>((ready) => {
			holder = withSyncLock(
				fx.repoDir,
				() =>
					new Promise<void>((r) => {
						release = r;
						ready();
					}),
			);
		});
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

	it("passes extra files' custom merge through to writeOwned", async () => {
		await writeRule("style", "Be terse.");
		const loaded = await loadPolicy(fx.repoDir);
		if (loaded.kind !== "loaded") throw new Error("expected policy");
		const rendered = [
			renderRules(loaded.policy, "claude", null, { home: home(), os: process.platform }),
		];
		const target = path.join(home(), ".claude", "settings.json");
		await fs.writeFile(target, '{"keep":1}\n');
		const backupRoot = path.join(getStateDir(), "backups", "policy", "t1");
		const out = await applyPolicy(loaded.policy, rendered, {
			dirs: defaultHarnessDirs(),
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

describe("policy accept-hook", () => {
	const hooksFile = () => path.join(fx.repoDir, "policy", "hooks.yaml");
	const seedHook = async (status: string) => {
		await writeRule("style", "Be terse.");
		await fs.writeFile(
			hooksFile(),
			`hooks:\n  - id: fmt-1\n    event: post_tool\n    command: /opt/fmt.sh\n    harnesses: [codex]\n    status: ${status}\n    provenance:\n      source: ingest:claude:h\n      addedAt: 2026-01-01T00:00:00Z\n`,
		);
	};

	it("activates a pending hook, exit 0", async () => {
		await seedHook("pending");
		await runCli("accept-hook", "fmt-1", "--repo", fx.repoDir);
		expect(process.exitCode).not.toBe(1);
		expect(lines.join("\n")).toContain("Hook fmt-1 accepted");
		expect(await read(hooksFile())).toContain("status: active");
	});

	it("exits 1 for an unknown id or an already active hook, leaving hooks.yaml unchanged", async () => {
		await seedHook("active");
		const before = await read(hooksFile());
		await runCli("accept-hook", "fmt-1", "--repo", fx.repoDir);
		await runCli("accept-hook", "nope", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		expect(errs.join("\n")).toContain("No pending hook with id nope");
		expect(await read(hooksFile())).toBe(before);
	});

	it("exits 1 when hooks.yaml is absent", async () => {
		await writeRule("style", "Be terse.");
		await runCli("accept-hook", "fmt-1", "--repo", fx.repoDir);
		expect(process.exitCode).toBe(1);
		expect(errs.join("\n")).toContain("No pending hook");
		await expect(fs.access(hooksFile())).rejects.toThrow();
	});
});

describe("policy apply report de-duplication", () => {
	const rejected = () => lines.filter((l) => l.includes("Ingest rejected allow entry"));
	const seed = async (allow: string[]) => {
		await writeRule("style", "Be terse.");
		await fs.writeFile(
			path.join(fx.repoDir, "policy", "permissions.yaml"),
			"posture: no-prompts\nallow: []\ndenyFloor: []\n",
		);
		await fs.writeFile(
			path.join(home(), ".claude", "settings.json"),
			JSON.stringify({ permissions: { allow } }),
		);
	};

	it("prints identical rejected lines once, then again after the set changes", async () => {
		await seed(["Bash(rm -rf /)"]);
		await runCli("apply", "--repo", fx.repoDir);
		expect(rejected()).toHaveLength(1);
		lines = [];
		await runCli("apply", "--repo", fx.repoDir);
		expect(rejected()).toHaveLength(0);
		await seed(["Bash(rm -rf /)", "Bash(rm -rf ~)"]);
		lines = [];
		await runCli("apply", "--repo", fx.repoDir);
		expect(rejected()).toHaveLength(2);
		const state = await read(path.join(getStateDir(), "policy-reported.json"));
		expect(state).not.toContain("rm -rf");
	});

	it("still prints every line and exits 0 when the state file cannot be used", async () => {
		await seed(["Bash(rm -rf /)"]);
		await fs.mkdir(path.join(getStateDir(), "policy-reported.json"), { recursive: true });
		try {
			await runCli("apply", "--repo", fx.repoDir);
			expect(process.exitCode).toBe(0);
			expect(rejected()).toHaveLength(1);
		} finally {
			await fs.rm(path.join(getStateDir(), "policy-reported.json"), {
				recursive: true,
				force: true,
			});
		}
	});
});
