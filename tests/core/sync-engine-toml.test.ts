import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Environment } from "../../src/core/environment.js";
import { syncPull, syncPush, syncStatus } from "../../src/core/sync-engine.js";
import { gitClient } from "../../src/git/client.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

let fx: SyncFixture;
let codexDir: string;
let env: Environment;

const CONFIG = (home: string): string =>
	`# keep me\nmodel = "gpt-5"\n[mcp_servers.fs]\ncommand = "${home}/bin/mcp-fs" # trailing\n`;

beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["codex"] });
	codexDir = path.join(fx.home, ".codex");
	env = {
		id: "codex",
		displayName: "Codex",
		getConfigDir: () => codexDir,
		getSyncTargets: () => ["config.toml", "bad.toml"],
		getPluginSyncPatterns: () => [],
		getIgnorePatterns: () => [],
		getPathRewriteTargets: () => ["config.toml", "bad.toml"],
		getSkillsSubdir: () => null,
	};
	await fs.writeFile(path.join(fx.repoDir, ".sync-version"), "2\n");
	const git = gitClient(fx.repoDir);
	await git.add(".sync-version");
	await git.commit("v2");
	await git.push("origin", "main");
});

afterEach(async () => {
	await fx.cleanup();
});

describe("Codex config.toml sync round trip", () => {
	it("pushes with {{HOME}} and pulls back expanded, comments intact", async () => {
		await fs.writeFile(path.join(codexDir, "config.toml"), CONFIG(fx.home));
		const opts = {
			syncRepoDir: fx.repoDir,
			environments: [env],
			homeDir: fx.home,
			skipDiscovery: true,
			noProvision: true,
		};
		const push = await syncPush(opts);
		expect(push.errors).toBeUndefined();
		const repoCopy = await fs.readFile(path.join(fx.repoDir, "codex", "config.toml"), "utf-8");
		expect(repoCopy).toBe(CONFIG("{{HOME}}"));
		expect(
			await gitClient(fx.repoDir).raw("ls-tree", "-r", "origin/main", "--name-only"),
		).toContain("codex/config.toml");

		await fs.rm(path.join(codexDir, "config.toml"));
		const pull = await syncPull(opts);
		expect(pull.errors).toBeUndefined();
		expect(await fs.readFile(path.join(codexDir, "config.toml"), "utf-8")).toBe(CONFIG(fx.home));
		const status = await syncStatus(opts);
		expect(status.modifications ?? []).toEqual([]);
	});

	it("a file whose expansion throws is reported and does not block the good file", async () => {
		const quoteHome = `${fx.home}/o'brien`;
		await fs.writeFile(path.join(codexDir, "config.toml"), CONFIG(quoteHome));
		const opts = {
			syncRepoDir: fx.repoDir,
			environments: [env],
			homeDir: quoteHome,
			skipDiscovery: true,
			noProvision: true,
		};
		await syncPush(opts);
		// A literal string expands into invalid TOML when the home contains a quote.
		await fs.writeFile(path.join(fx.repoDir, "codex", "bad.toml"), "b = '{{HOME}}/x'\n");
		const git = gitClient(fx.repoDir);
		await git.add("codex/bad.toml");
		await git.commit("bad");
		await git.push("origin", "main");

		await fs.rm(path.join(codexDir, "config.toml"));
		const pull = await syncPull(opts);
		expect(Object.keys(pull.errors ?? {})).toEqual(["codex/bad.toml"]);
		expect(pull.errors?.["codex/bad.toml"]).toMatch(/does not parse/);
		await expect(fs.access(path.join(codexDir, "bad.toml"))).rejects.toThrow();
		expect(await fs.readFile(path.join(codexDir, "config.toml"), "utf-8")).toBe(CONFIG(quoteHome));
	});

	it("pulls an old-format {{HOME}} project key as the real home, and pushes it back as {{HOME}}", async () => {
		const opts = {
			syncRepoDir: fx.repoDir,
			environments: [env],
			homeDir: fx.home,
			skipDiscovery: true,
			noProvision: true,
		};
		await fs.mkdir(path.join(fx.repoDir, "codex"), { recursive: true });
		await fs.writeFile(
			path.join(fx.repoDir, "codex", "config.toml"),
			'[projects."{{HOME}}/code/app"]\ntrust_level = "trusted"\n',
		);
		const git = gitClient(fx.repoDir);
		await git.add("codex/config.toml");
		await git.commit("old format");
		await git.push("origin", "main");
		const pull = await syncPull(opts);
		expect(pull.errors).toBeUndefined();
		const local = path.join(codexDir, "config.toml");
		expect(await fs.readFile(local, "utf-8")).toBe(
			`[projects."${fx.home}/code/app"]\ntrust_level = "trusted"\n`,
		);

		await fs.writeFile(local, `[projects."${fx.home}/other"]\ntrust_level = "trusted"\n`);
		const push = await syncPush(opts);
		expect(push.errors).toBeUndefined();
		expect(await fs.readFile(path.join(fx.repoDir, "codex", "config.toml"), "utf-8")).toBe(
			'[projects."{{HOME}}/other"]\ntrust_level = "trusted"\n',
		);
	});
});
