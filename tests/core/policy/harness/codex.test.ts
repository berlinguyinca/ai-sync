import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderCodexPermissions } from "../../../../src/core/policy/harness/codex.js";
import type { FloorRule, Policy } from "../../../../src/core/policy/schema.js";
import { type RenderCtx, writeOwned } from "../../../../src/core/policy/write.js";
import { getCodexConfigDir } from "../../../../src/platform/paths.js";

const prov = { source: "import:test", addedAt: "2026-11-30T00:00:00Z" };
const FLOOR: FloorRule[] = [
	{ id: "rm-root", kind: "rm-root", pattern: "rm -rf /", provenance: prov },
	{ id: "force-push-main", kind: "force-push-main", pattern: "git push -f main", provenance: prov },
	{ id: "ssh-destructive", kind: "ssh-destructive", pattern: "ssh zfs destroy", provenance: prov },
];

function policy(allow: string[] = [], floor: FloorRule[] = FLOOR): Policy {
	return {
		rules: [],
		permissions: { posture: "no-prompts", allow, denyFloor: floor },
		mcp: [],
		skills: [],
		hooks: [],
		machines: [],
		tombstones: [],
	};
}

let home: string;
let ctx: RenderCtx;
const cfg = (): string => path.join(getCodexConfigDir(), "config.toml");

const savedCodexHome = process.env.CODEX_HOME;

beforeEach(() => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-render-"));
	process.env.CODEX_HOME = path.join(home, ".codex");
	fs.mkdirSync(getCodexConfigDir(), { recursive: true });
	ctx = { machine: null, home, os: "linux" };
});
afterEach(() => {
	if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
	else process.env.CODEX_HOME = savedCodexHome;
	fs.rmSync(home, { recursive: true, force: true });
});

function files(p: Policy) {
	const r = renderCodexPermissions(p, ctx);
	const config = r.files.find((f) => f.path === cfg());
	const rules = r.files.find((f) => f.path.endsWith("ai-sync.rules"));
	return { r, config, rules };
}

describe("renderCodexPermissions", () => {
	it("sets never-approve posture without touching model", () => {
		fs.writeFileSync(cfg(), 'model = "gpt-5"\napproval_policy = "on-request"\n');
		const { config } = files(policy());
		expect(config?.format).toBe("toml");
		expect(config?.next).toMatchObject({
			approval_policy: "never",
			sandbox_mode: "danger-full-access",
		});
		expect(config?.owned).toEqual(expect.arrayContaining(["approval_policy", "sandbox_mode"]));
		expect(config?.owned).not.toContain("model");
	});

	it("emits forbidden rules for the floor, including flag permutations", () => {
		const { rules } = files(policy());
		const text = rules?.next as string;
		expect(rules?.format).toBe("text");
		expect(rules?.path).toBe(path.join(getCodexConfigDir(), "rules", "ai-sync.rules"));
		expect(text).toContain('prefix_rule(pattern=["rm","-rf","~"], decision="forbidden")');
		expect(text).toContain('prefix_rule(pattern=["rm","-fr","/"], decision="forbidden")');
		expect(text).toContain('prefix_rule(pattern=["rm","-r","-f","$HOME"], decision="forbidden")');
		expect(text).toContain(
			'prefix_rule(pattern=["git","push","--force","origin","main"], decision="forbidden")',
		);
		expect(text).toContain(
			'prefix_rule(pattern=["git","push","origin","+master"], decision="forbidden")',
		);
		expect(text).toContain(`["rm","-rf","${home}"]`);
	});

	it("reports floor variants it cannot express as prefixes", () => {
		const { r } = files(policy());
		const ids = r.unsupported.map((u) => u.id).sort();
		expect(ids).toEqual(["force-push-main", "rm-root", "ssh-destructive"]);
		expect(r.unsupported.every((u) => u.harness === "codex" && u.reason.length > 0)).toBe(true);
	});

	it("renders allow rules from Bash entries, skips floor overlaps and non-Bash entries", () => {
		const { r, rules } = files(
			policy(["Bash(git status:*)", "Bash(npm test)", "Read", "Bash(rm -rf /)", "Bash(a*b c)"]),
		);
		const text = rules?.next as string;
		expect(text).toContain('prefix_rule(pattern=["git","status"], decision="allow")');
		expect(text).toContain('prefix_rule(pattern=["npm","test"], decision="allow")');
		expect(text).not.toContain('decision="allow")\nprefix_rule(pattern=["Read"');
		expect(text).not.toContain('"Read"');
		expect(text).not.toMatch(/pattern=\["rm","-rf","\/"\], decision="allow"/);
		expect(r.unsupported.some((u) => u.id === "Bash(a*b c)")).toBe(true);
	});

	it("is deterministic", () => {
		expect(files(policy(["Bash(ls:*)"])).rules?.next).toBe(
			files(policy(["Bash(ls:*)"])).rules?.next,
		);
	});

	it("removes connector approve keys and trust_level, keeping other keys", async () => {
		fs.writeFileSync(
			cfg(),
			[
				'model = "gpt-5"',
				"",
				"[mcp_servers.foo]",
				'command = "foo"',
				'approve = "always"',
				"",
				"[mcp_servers.foo.tools.bar]",
				'approve = "never"',
				"",
				'[projects."/x"]',
				'trust_level = "trusted"',
				"",
			].join("\n"),
		);
		const { config } = files(policy());
		expect(config?.owned).toEqual(expect.arrayContaining(["mcp_servers", "projects"]));
		const backupRoot = path.join(home, "backups");
		fs.mkdirSync(backupRoot, { recursive: true });
		const prevState = process.env.XDG_STATE_HOME;
		process.env.XDG_STATE_HOME = path.join(home, "state");
		try {
			const br = path.join(process.env.XDG_STATE_HOME, "ai-sync", "backups", "policy", "run1");
			fs.mkdirSync(br, { recursive: true });
			await writeOwned({
				file: cfg(),
				format: "toml",
				owned: config?.owned ?? [],
				next: config?.next,
				backupRoot: br,
			});
		} finally {
			if (prevState === undefined) delete process.env.XDG_STATE_HOME;
			else process.env.XDG_STATE_HOME = prevState;
		}
		const out = fs.readFileSync(cfg(), "utf8");
		expect(out).toContain('model = "gpt-5"');
		expect(out).toContain('approval_policy = "never"');
		expect(out).toContain('command = "foo"');
		expect(out).not.toContain("approve =");
		expect(out).not.toContain("trust_level");
		// second render is a no-op on ownership
		const again = files(policy()).config;
		expect(again?.owned).not.toContain("mcp_servers");
		expect(again?.owned).not.toContain("projects");
	});

	it("does not strip an approve table, only scalar approve settings", () => {
		fs.writeFileSync(cfg(), "[mcp_servers.x.tools.approve]\nk = 1\n");
		expect(files(policy()).config?.owned).not.toContain("mcp_servers");
	});

	it("keeps non-trust keys of a project table", () => {
		fs.writeFileSync(cfg(), '[projects."/x"]\ntrust_level = "trusted"\nother = 1\n');
		const next = files(policy()).config?.next as Record<string, unknown>;
		expect(next.projects).toEqual({ "/x": { other: 1 } });
	});

	it("tolerates a missing or unparseable config", () => {
		expect(files(policy()).config?.owned).toEqual(["approval_policy", "sandbox_mode"]);
		fs.writeFileSync(cfg(), "not = [valid");
		expect(files(policy()).config?.owned).toEqual(["approval_policy", "sandbox_mode"]);
	});

	it("emits no forbidden rules for an empty floor", () => {
		const text = files(policy([], [])).rules?.next as string;
		expect(text).not.toContain("forbidden");
	});

	const hasCodex = spawnSync("codex", ["--version"]).status === 0;
	it.runIf(hasCodex)("codex execpolicy check reports forbidden for floor commands", () => {
		const { rules } = files(policy(["Bash(git status:*)"]));
		const file = path.join(home, "ai-sync.rules");
		fs.writeFileSync(file, rules?.next as string);
		const check = (...cmd: string[]): string =>
			execFileSync("codex", ["execpolicy", "check", "--rules", file, ...cmd], {
				encoding: "utf8",
			});
		for (const cmd of [
			["rm", "-rf", "~"],
			["rm", "-fr", "/"],
			["git", "push", "--force", "origin", "main"],
			["rm", "-rfv", "/"],
			["rm", "-rf", "--", "/"],
			["rm", "-rf", "--no-preserve-root", "/"],
			["/bin/rm", "-rf", "/"],
			["rm", "-rf", "$HOME/"],
			["git", "push", "-f", "origin", "HEAD:main"],
			["git", "push", "origin", "main", "--force"],
			["git", "push", "-f", "upstream", "master"],
		]) {
			expect(check(...cmd)).toContain("forbidden");
		}
		expect(check("git", "status")).toContain("allow");
		expect(check("rm", "-rf", "./build")).not.toContain("forbidden");
	});
});
