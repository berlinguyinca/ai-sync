import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Environment } from "../../src/core/environment.js";
import { type FileChange, syncPush } from "../../src/core/sync-engine.js";
import { gitClient } from "../../src/git/client.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

let fx: SyncFixture;
let codexDir: string;
let env: Environment;

const TARGETS = ["config.toml", "old.toml", "new.toml", "same.toml"];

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

async function porcelain(): Promise<string> {
	return gitClient(fx.repoDir).raw("status", "--porcelain", "-uall");
}

function sorted(changes: FileChange[]): FileChange[] {
	return [...changes].sort((a, b) => a.path.localeCompare(b.path));
}

beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["codex"] });
	codexDir = path.join(fx.home, ".codex");
	env = {
		id: "codex",
		displayName: "Codex",
		getConfigDir: () => codexDir,
		getSyncTargets: () => TARGETS,
		getPluginSyncPatterns: () => [],
		getIgnorePatterns: () => [],
		getPathRewriteTargets: () => ["config.toml"],
		getSkillsSubdir: () => null,
	};
	await fs.writeFile(path.join(fx.repoDir, ".sync-version"), "2\n");
	const git = gitClient(fx.repoDir);
	await git.add(".sync-version");
	await git.commit("v2");
	await git.push("origin", "main");

	// Baseline: push once so the repo holds config.toml, old.toml and same.toml.
	await fs.writeFile(path.join(codexDir, "config.toml"), `a = "${fx.home}/x"\n`);
	await fs.writeFile(path.join(codexDir, "old.toml"), "old = 1\n");
	await fs.writeFile(path.join(codexDir, "same.toml"), "same = 1\n");
	await syncPush(opts());
});

afterEach(async () => {
	await fx.cleanup();
});

describe("syncPush dry run is side-effect free", () => {
	it("leaves untracked and staged files in the sync repo untouched", async () => {
		await fs.writeFile(path.join(fx.repoDir, "handmade.txt"), "keep me\n");
		await fs.mkdir(path.join(fx.repoDir, ".ai-sync-staging"), { recursive: true });
		await fs.writeFile(path.join(fx.repoDir, ".ai-sync-staging", "merge.json"), "{}\n");
		await fs.writeFile(path.join(fx.repoDir, "staged.txt"), "staged\n");
		await gitClient(fx.repoDir).add("staged.txt");
		await fs.writeFile(path.join(fx.repoDir, "codex", "same.toml"), "hand edit\n");
		await fs.writeFile(path.join(codexDir, "config.toml"), `a = "${fx.home}/y"\n`);
		await fs.writeFile(path.join(codexDir, "new.toml"), "n = 1\n");
		await fs.rm(path.join(codexDir, "old.toml"));

		const before = await porcelain();
		const result = await syncPush(opts({ dryRun: true }));
		expect(result.dryRun).toBe(true);
		expect(result.pushed).toBe(false);
		expect(await porcelain()).toBe(before);
		expect(await fs.readFile(path.join(fx.repoDir, "handmade.txt"), "utf-8")).toBe("keep me\n");
		expect(
			await fs.readFile(path.join(fx.repoDir, ".ai-sync-staging", "merge.json"), "utf-8"),
		).toBe("{}\n");
		expect(await fs.readFile(path.join(fx.repoDir, "codex", "same.toml"), "utf-8")).toBe(
			"hand edit\n",
		);
	});

	it("reports no changes when local matches the repo", async () => {
		const result = await syncPush(opts({ dryRun: true }));
		expect(result.message).toBe("Dry run: no changes detected");
		expect(result.fileChanges).toEqual([]);
		expect(await porcelain()).toBe("");
	});

	it("reports the same changes a real push stages", async () => {
		await fs.writeFile(path.join(codexDir, "config.toml"), `a = "${fx.home}/y"\n`);
		await fs.writeFile(path.join(codexDir, "new.toml"), "n = 1\n");
		await fs.rm(path.join(codexDir, "old.toml"));

		const dry = await syncPush(opts({ dryRun: true }));
		expect(await porcelain()).toBe("");
		const real = await syncPush(opts());

		expect(sorted(dry.fileChanges)).toEqual(sorted(real.fileChanges));
		expect(sorted(dry.fileChanges)).toEqual([
			{ path: "codex/config.toml", type: "modified" },
			{ path: "codex/new.toml", type: "added" },
			{ path: "codex/old.toml", type: "deleted" },
		]);
		expect(sorted(dry.perEnvironment?.codex?.fileChanges ?? [])).toEqual(
			sorted(real.perEnvironment?.codex?.fileChanges ?? []),
		);
		expect(dry.perEnvironment?.codex?.filesUpdated).toBe(3);
		expect(dry.filesUpdated).toBe(real.filesUpdated);
	});

	it("applies {{HOME}} rewriting before comparing", async () => {
		// Unchanged local content must not look modified just because of the token.
		const result = await syncPush(opts({ dryRun: true }));
		expect(result.fileChanges.map((c) => c.path)).not.toContain("codex/config.toml");
	});
});

describe("syncPush dry run, v1 flat repo", () => {
	it("matches a real push and does not write", async () => {
		const flat = await createSyncFixture({ envs: [] });
		try {
			const claudeDir = path.join(flat.home, ".claude");
			await fs.mkdir(claudeDir, { recursive: true });
			await fs.writeFile(path.join(claudeDir, "CLAUDE.md"), "# one\n");
			const base = {
				syncRepoDir: flat.repoDir,
				claudeDir,
				homeDir: flat.home,
				skipDiscovery: true,
			};
			await syncPush(base);
			await fs.writeFile(path.join(claudeDir, "CLAUDE.md"), "# two\n");
			await fs.writeFile(path.join(claudeDir, "settings.json"), `{"p":"${flat.home}/z"}\n`);
			await fs.writeFile(path.join(flat.repoDir, "handmade.txt"), "keep\n");

			const dry = await syncPush({ ...base, dryRun: true });
			expect(await fs.readFile(path.join(flat.repoDir, "handmade.txt"), "utf-8")).toBe("keep\n");
			expect(await fs.readFile(path.join(flat.repoDir, "CLAUDE.md"), "utf-8")).toBe("# one\n");
			await fs.rm(path.join(flat.repoDir, "handmade.txt"));
			const real = await syncPush(base);
			expect(sorted(dry.fileChanges)).toEqual(sorted(real.fileChanges));
			expect(dry.fileChanges.length).toBe(2);
		} finally {
			await flat.cleanup();
		}
	});
});
