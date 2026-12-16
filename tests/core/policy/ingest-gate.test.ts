import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { handlePolicyApply } from "../../../src/cli/commands/policy.js";
import { defaultMergeConfig } from "../../../src/core/merge/config.js";
import type { MergeInput, MergeResolver } from "../../../src/core/merge/resolver.js";
import { type GateContext, ingestWithHeadGate } from "../../../src/core/policy/ingest-gate.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]): Promise<string> =>
	(await run("git", args, { cwd })).stdout.trim();
const read = (f: string) => fs.readFile(f, "utf8");
const claudeFile = () => path.join(os.homedir(), ".claude", "CLAUDE.md");
const BLOCK = (id: string) =>
	new RegExp(`<!-- ai-sync:rule ${id} -->[\\s\\S]*?<!-- /ai-sync:rule -->\\n?`);

let fx: SyncFixture;
let other: string;
let stateDir: string;
let savedInstall: string | undefined;
let installDir: string;

async function writeRule(repo: string, id: string, body: string): Promise<void> {
	const dir = path.join(repo, "policy", "rules");
	await fs.mkdir(dir, { recursive: true });
	const fm = `id: ${id}\nharnesses: [all]\nprovenance:\n  source: import:claude\n  addedAt: 2026-01-01T00:00:00Z\n`;
	await fs.writeFile(path.join(dir, `${id}.md`), `---\n${fm}---\n${body}\n`);
}
async function commitPush(repo: string, msg: string): Promise<void> {
	await git(repo, "add", "policy");
	await git(repo, "commit", "-m", msg);
	await git(repo, "push", "origin", "main");
}
const tombstoneIds = async (repo: string): Promise<string[]> => {
	const raw = await read(path.join(repo, "policy", "tombstones.yaml"));
	return (parseYaml(raw) as { tombstones: { id: string }[] }).tombstones.map((t) => t.id);
};

const resolverOf = (fn: (i: MergeInput) => string): MergeResolver => ({
	name: "test-resolver",
	available: async () => true,
	resolve: async (i) => ({ mergedContent: fn(i) }),
});
const gate = (over: Partial<GateContext>) =>
	ingestWithHeadGate({
		repoDir: fx.repoDir,
		stateDir,
		ingest: async () => undefined,
		...over,
	});

beforeEach(async () => {
	fx = await createSyncFixture();
	installDir = await fs.mkdtemp(path.join(os.tmpdir(), "gate-"));
	stateDir = path.join(installDir, "state");
	savedInstall = process.env.AI_SYNC_INSTALL_DIR;
	process.env.AI_SYNC_INSTALL_DIR = installDir;
	other = path.join(path.dirname(fx.repoDir), "other");
	await git(path.dirname(fx.repoDir), "clone", fx.remoteDir, other);
	await fs.mkdir(path.join(os.homedir(), ".claude"), { recursive: true });
});

afterEach(async () => {
	if (savedInstall === undefined) delete process.env.AI_SYNC_INSTALL_DIR;
	else process.env.AI_SYNC_INSTALL_DIR = savedInstall;
	await fs.rm(installDir, { recursive: true, force: true });
	await fs.rm(path.join(os.homedir(), ".claude"), { recursive: true, force: true });
	await fs.rm(path.join(os.homedir(), ".local"), { recursive: true, force: true });
	await fx.cleanup();
});

describe("ingestWithHeadGate: lagging clone", () => {
	it("pulls before ingesting, so a remote addition survives the local deletion", async () => {
		await writeRule(fx.repoDir, "style", "Be terse.");
		await writeRule(fx.repoDir, "keep", "Keep notes.");
		await commitPush(fx.repoDir, "rules");
		await handlePolicyApply({ repoDir: fx.repoDir });
		// Another machine adds a rule while this clone lags behind.
		await git(other, "pull", "origin", "main");
		await writeRule(other, "extra", "Added elsewhere.");
		await commitPush(other, "add extra");
		await fs.writeFile(claudeFile(), (await read(claudeFile())).replace(BLOCK("style"), ""));

		const out = await gate({ ingest: () => handlePolicyApply({ repoDir: fx.repoDir }) });

		expect(out).toEqual({ kind: "pulled-first" });
		expect(await read(path.join(fx.repoDir, "policy", "rules", "extra.md"))).toContain("elsewhere");
		await git(other, "pull", "origin", "main");
		expect(await tombstoneIds(other)).toEqual(["style"]);
		await expect(fs.access(path.join(other, "policy", "rules", "style.md"))).rejects.toThrow();
		await expect(
			fs.access(path.join(other, "policy", "rules", "extra.md")),
		).resolves.toBeUndefined();
		expect(await git(fx.repoDir, "rev-parse", "HEAD")).toBe(await git(other, "rev-parse", "HEAD"));
	});

	it("reports ok and pushes nothing when already at remote HEAD with no policy change", async () => {
		const before = await git(fx.remoteDir, "rev-parse", "main");
		expect(await gate({})).toEqual({ kind: "ok" });
		expect(await git(fx.remoteDir, "rev-parse", "main")).toBe(before);
	});

	it("does not call ingest when pulling first hits an unresolvable conflict", async () => {
		await writeRule(fx.repoDir, "style", "Be terse.");
		await commitPush(fx.repoDir, "rules");
		await git(other, "pull", "origin", "main");
		await writeRule(other, "style", "Be terse and kind.");
		await commitPush(other, "other edit");
		await writeRule(fx.repoDir, "style", "Be terse and fast.");
		await git(fx.repoDir, "add", "policy");
		await git(fx.repoDir, "commit", "-m", "local edit");
		let called = false;
		const out = await gate({
			ingest: async () => {
				called = true;
			},
		});
		expect(called).toBe(false);
		expect(out.kind).toBe("conflict");
		expect(JSON.parse(await read(path.join(stateDir, "conflict.json")))).toMatchObject({
			stage: "pull",
			files: ["policy/rules/style.md"],
		});
	});
});

describe("ingestWithHeadGate: push race", () => {
	const raceCtx = (resolver?: MergeResolver): Partial<GateContext> => ({
		merge: resolver ? { config: defaultMergeConfig(), resolver } : undefined,
		ingest: async () => {
			// The remote moves between the HEAD check and the push.
			await git(other, "pull", "origin", "main");
			await writeRule(other, "style", "Be terse and kind.");
			await commitPush(other, "racing edit");
			await writeRule(fx.repoDir, "style", "Be terse and fast.");
		},
	});
	beforeEach(async () => {
		await writeRule(fx.repoDir, "style", "Be terse.");
		await commitPush(fx.repoDir, "rules");
	});

	it("routes a conflicting policy edit to the AI merge and pushes the validated result", async () => {
		const resolver = resolverOf((i) =>
			i.local.replace("Be terse and fast.", "Be terse, kind and fast."),
		);
		expect(await gate(raceCtx(resolver))).toEqual({ kind: "ok" });
		await git(other, "pull", "origin", "main");
		expect(await read(path.join(other, "policy", "rules", "style.md"))).toContain(
			"Be terse, kind and fast.",
		);
		await expect(fs.access(path.join(stateDir, "conflict.json"))).rejects.toThrow();
	});

	it("keeps the last good policy and records conflict.json when the merge is invalid", async () => {
		const remoteBefore = await git(fx.remoteDir, "rev-parse", "main");
		const resolver = resolverOf(() => "no frontmatter here\n");
		const out = await gate(raceCtx(resolver));
		expect(out).toMatchObject({ kind: "conflict", files: ["policy/rules/style.md"] });
		const recorded = JSON.parse(await read(path.join(stateDir, "conflict.json")));
		expect(recorded).toMatchObject({ stage: "push" });
		expect(recorded.reason).toContain("validation");
		expect(await read(path.join(fx.repoDir, "policy", "rules", "style.md"))).toContain(
			"Be terse and fast.",
		);
		expect(await git(fx.repoDir, "status", "--porcelain")).toBe("");
		await expect(fs.access(path.join(fx.repoDir, ".git", "MERGE_HEAD"))).rejects.toThrow();
		expect(await git(fx.remoteDir, "rev-parse", "main")).not.toBe(remoteBefore); // racer's push only
		expect(await git(fx.remoteDir, "show", "main:policy/rules/style.md")).toContain("kind.");
	});

	it("rejects merged output that still holds conflict markers", async () => {
		const resolver = resolverOf((i) => `${i.local}\n<<<<<<< HEAD\n`);
		const out = await gate(raceCtx(resolver));
		expect(out.kind).toBe("conflict");
		expect(await read(path.join(stateDir, "conflict.json"))).toContain("conflict markers");
	});

	it("records a conflict without a resolver", async () => {
		const out = await gate(raceCtx());
		expect(out.kind).toBe("conflict");
		expect(await read(path.join(stateDir, "conflict.json"))).toContain("no AI merge resolver");
	});

	it("records a conflict when the resolver falls back", async () => {
		const failing: MergeResolver = {
			name: "down",
			available: async () => false,
			resolve: async () => {
				throw new Error("offline");
			},
		};
		const out = await gate(raceCtx(failing));
		expect(out.kind).toBe("conflict");
	});
});

describe("ingestWithHeadGate: safety limits", () => {
	it("never sends a conflict in permissions.yaml to the AI resolver", async () => {
		const perm = (n: string) => `posture: ${n}\n`;
		await fs.mkdir(path.join(fx.repoDir, "policy"), { recursive: true });
		await fs.writeFile(path.join(fx.repoDir, "policy", "permissions.yaml"), perm("no-prompts"));
		await commitPush(fx.repoDir, "perm");
		let asked = false;
		const resolver = resolverOf((i) => {
			asked = true;
			return i.local;
		});
		const out = await gate({
			merge: { config: defaultMergeConfig(), resolver },
			ingest: async () => {
				await git(other, "pull", "origin", "main");
				await fs.writeFile(path.join(other, "policy", "permissions.yaml"), "posture: prompts\n");
				await commitPush(other, "race");
				await fs.writeFile(path.join(fx.repoDir, "policy", "permissions.yaml"), "posture: x\n");
			},
		});
		expect(out.kind).toBe("conflict");
		expect(asked).toBe(false);
		expect(await read(path.join(stateDir, "conflict.json"))).toContain("not AI-mergeable");
		expect(await git(fx.repoDir, "status", "--porcelain")).toBe("");
	});

	it("records a failure instead of throwing when the tree is dirty during pull-first", async () => {
		await git(other, "pull", "origin", "main");
		await writeRule(other, "style", "Remote.");
		await commitPush(other, "remote");
		await fs.writeFile(path.join(fx.repoDir, "README.md"), "dirty\n");
		const out = await gate({});
		expect(out.kind).toBe("conflict");
		expect(await read(path.join(stateDir, "conflict.json"))).toContain("fetch/rebase failed");
	});
});
