import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importPermissions } from "../../../src/core/policy/import-permissions.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

let fx: SyncFixture;
const ENV_KEYS = ["CODEX_HOME", "XDG_CONFIG_HOME"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
	fx = await createSyncFixture();
	for (const k of ENV_KEYS) saved[k] = process.env[k];
	delete process.env.CODEX_HOME;
	process.env.XDG_CONFIG_HOME = path.join(fx.home, ".config");
});
afterEach(async () => {
	for (const k of ENV_KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	await fx.cleanup();
});

async function put(rel: string[], content: unknown): Promise<void> {
	const file = path.join(fx.home, ...rel);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
}
const claude = (permissions: unknown) => put([".claude", "settings.json"], { permissions });
const codexRules = (text: string, name = "default.rules") => put([".codex", "rules", name], text);
const opencode = (permission: unknown) =>
	put([".config", "opencode", "opencode.json"], { permission });

describe("importPermissions", () => {
	it("returns an empty import when no harness config exists", async () => {
		const r = await importPermissions(fx.home);
		expect(r).toEqual({ allow: [], report: { dropped: [], denies: [], unmapped: [] } });
	});

	it("drops a PID literal from a Codex rules fixture with a reason", async () => {
		await codexRules(
			'prefix_rule(pattern=["go", "test"], decision="allow")\nprefix_rule(pattern=["kill", "34782"], decision="allow")\n',
		);
		const r = await importPermissions(fx.home);
		expect(r.allow).toEqual(["Bash(go test:*)"]);
		expect(r.report.dropped).toHaveLength(1);
		expect(r.report.dropped[0]?.entry).toBe("Bash(kill 34782:*)");
		expect(r.report.dropped[0]?.reason).toMatch(/process id/i);
	});

	it("lists an allow present in Claude only once, and in the union across harnesses", async () => {
		await claude({ allow: ["Bash(git add:*)", "Bash(git add:*)", "WebFetch"] });
		await codexRules('prefix_rule(pattern=["git", "add"], decision="allow")\n');
		await opencode({ bash: { "git add *": "allow", "npm test": "allow" } });
		const r = await importPermissions(fx.home);
		expect(r.allow.filter((e) => e === "Bash(git add:*)")).toHaveLength(1);
		expect(r.allow).toEqual(
			expect.arrayContaining(["WebFetch", "Bash(git add:*)", "Bash(npm test)"]),
		);
		expect(new Set(r.allow).size).toBe(r.allow.length);
	});

	it("reports Claude deny entries and removes a denied entry from allow", async () => {
		await claude({ allow: ["Bash(rm:*)", "Bash(ls:*)"], deny: ["Bash(rm:*)"] });
		const r = await importPermissions(fx.home);
		expect(r.report.denies).toEqual([{ harness: "claude", entry: "Bash(rm:*)" }]);
		expect(r.allow).toEqual(["Bash(ls:*)"]);
		expect(r.report.dropped).toEqual([
			{ entry: "Bash(rm:*)", reason: expect.stringMatching(/denied in claude/) },
		]);
	});

	it("reports Codex forbidden rules and OpenCode deny patterns as denies", async () => {
		await codexRules('prefix_rule(pattern=["rm", "-rf"], decision="forbidden")\n');
		await opencode({ bash: { "git push --force *": "deny", "ls *": "allow" } });
		const r = await importPermissions(fx.home);
		expect(r.report.denies).toEqual(
			expect.arrayContaining([
				{ harness: "codex", entry: "Bash(rm -rf:*)" },
				{ harness: "opencode", entry: "Bash(git push --force:*)" },
			]),
		);
		expect(r.allow).toEqual(["Bash(ls:*)"]);
	});

	it("drops single-file script runs and SHA literals but keeps general entries", async () => {
		await claude({
			allow: [
				"Bash(bash /home/u/run-once.sh)",
				"Bash(python3 scripts/fix.py)",
				"Bash(git show 3f2a9c1d4e5b6a7980123456789abcdef0123456)",
				"Bash(kill:*)",
				"Bash(npm run build:*)",
			],
		});
		const r = await importPermissions(fx.home);
		expect(r.allow).toEqual(["Bash(kill:*)", "Bash(npm run build:*)"]);
		expect(r.report.dropped.map((d) => d.entry)).toHaveLength(3);
	});

	it("parses shell-wrapper and escaped Codex patterns, skips unparseable lines", async () => {
		await codexRules(
			[
				"# a comment",
				'prefix_rule(pattern=["/bin/bash", "-lc", "go test ./... -count=1"], decision="allow")',
				'prefix_rule(pattern=["sh", "-c", "find x -name \\\'*_test.go\\\'"], decision="allow")',
				'prefix_rule(pattern=[["a", "b"], "c"], decision="allow")',
				'prefix_rule(pattern=["ok"], decision="prompt")',
				"garbage",
			].join("\n"),
		);
		await codexRules('prefix_rule(pattern=["generated"], decision="allow")\n', "ai-sync.rules");
		const r = await importPermissions(fx.home);
		expect(r.allow).toContain("Bash(/bin/bash -lc go test ./... -count=1)");
		expect(r.allow).toContain("Bash(sh -c find x -name '*_test.go')");
		expect(r.allow).not.toContain("Bash(generated:*)");
		expect(r.report.unmapped.length).toBeGreaterThanOrEqual(1);
	});

	it("handles OpenCode blanket posture and ask, and never imports Codex trust_level paths", async () => {
		await opencode({ bash: "allow", edit: "allow" });
		await put(
			[".codex", "config.toml"],
			'[projects."/home/u/a"]\ntrust_level = "trusted"\n[projects."/home/u/b"]\ntrust_level = "trusted"\n',
		);
		const r = await importPermissions(fx.home);
		expect(r.allow).toEqual([]);
		expect(r.allow.join("")).not.toContain("/home/u/a");
		expect(r.report.unmapped.join("\n")).toMatch(/opencode.*blanket/i);
		expect(r.report.unmapped.join("\n")).toMatch(/2 trust_level/);
	});

	it("reports malformed config instead of throwing, and honours CODEX_HOME", async () => {
		await put([".claude", "settings.json"], "{not json");
		await put([".config", "opencode", "opencode.json"], "[]");
		process.env.CODEX_HOME = path.join(fx.home, "codex-alt");
		await put(
			["codex-alt", "rules", "x.rules"],
			'prefix_rule(pattern=["make"], decision="allow")\n',
		);
		await put(["codex-alt", "config.toml"], "= bad toml");
		const r = await importPermissions(fx.home);
		expect(r.allow).toEqual(["Bash(make:*)"]);
		expect(r.report.unmapped.join("\n")).toMatch(/settings\.json/);
	});

	it("tolerates non-string and non-array fields", async () => {
		await claude({ allow: "nope", deny: [1, "Bash(x:*)"] });
		await opencode({ bash: { "a *": 3, "b *": "ask" } });
		const r = await importPermissions(fx.home);
		expect(r.allow).toEqual([]);
		expect(r.report.denies).toEqual([{ harness: "claude", entry: "Bash(x:*)" }]);
	});

	it("a broader or differently spelled deny removes the allow (deny wins across harnesses)", async () => {
		await claude({
			allow: ["Bash(rm -rf /tmp/x)", "Bash(curl *)", "Bash(git push:*)", "Bash(ls *)"],
			deny: ["Bash(rm:*)"],
			ask: ["Bash(git push:*)"],
		});
		await codexRules('prefix_rule(pattern=["curl"], decision="forbidden")\n');
		const r = await importPermissions(fx.home);
		expect(r.allow).toEqual(["Bash(ls:*)"]);
		expect(r.report.dropped.map((d) => d.reason).sort()).toEqual([
			"ask in claude",
			"denied in claude",
			"denied in codex",
		]);
	});

	it("keeps unparseable forbidden rules as denies without echoing rule text", async () => {
		await codexRules(
			'prefix_rule(pattern=["git", ["add","commit"]], decision="forbidden", justification="tok-SECRET")\nprefix_rule(pattern=["ls"], decision="allow", justification="why")\n',
		);
		const r = await importPermissions(fx.home);
		expect(r.allow).toEqual(["Bash(ls:*)"]);
		expect(r.report.denies).toHaveLength(1);
		expect(JSON.stringify(r)).not.toContain("tok-SECRET");
	});

	it("reports OpenCode blanket deny and treats ask/prompt as blocking", async () => {
		await opencode({ bash: { "*": "deny", "git *": "ask" } });
		await claude({ allow: ["Bash(git status:*)"] });
		const r = await importPermissions(fx.home);
		expect(r.report.denies).toEqual([{ harness: "opencode", entry: "Bash(*)" }]);
		expect(r.allow).toEqual([]);
	});

	it("keeps durable relative script prefixes but drops absolute or exact script runs", async () => {
		await claude({
			allow: ["Bash(./scripts/test.sh:*)", "Bash(/opt/x/run.sh:*)", "Bash(./one.sh)"],
		});
		const r = await importPermissions(fx.home);
		expect(r.allow).toEqual(["Bash(./scripts/test.sh:*)"]);
	});

	it("does not modify any config file", async () => {
		await claude({ allow: ["Bash(ls:*)"] });
		const file = path.join(fx.home, ".claude", "settings.json");
		const before = await fs.readFile(file, "utf8");
		const mtime = (await fs.stat(file)).mtimeMs;
		await importPermissions(fx.home);
		expect(await fs.readFile(file, "utf8")).toBe(before);
		expect((await fs.stat(file)).mtimeMs).toBe(mtime);
	});

	it("an OpenCode blanket deny drops every Bash allow", async () => {
		await opencode({ bash: { "*": "deny" } });
		await claude({ allow: ["Bash(git status:*)", "Bash(ls)"] });
		const r = await importPermissions(fx.home);
		expect(r.allow).toEqual([]);
		expect(r.report.dropped.map((d) => d.reason)).toEqual([
			"denied in opencode",
			"denied in opencode",
		]);
	});
});
