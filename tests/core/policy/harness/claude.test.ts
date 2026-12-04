import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CLAUDE_NON_PROMPTING_MODE,
	claudeSettingsMerge,
	renderClaudePermissions,
	toClaudeDeny,
} from "../../../../src/core/policy/harness/claude.js";
import type { FloorRule, Policy } from "../../../../src/core/policy/schema.js";
import { writeOwned } from "../../../../src/core/policy/write.js";
import { getStateDir } from "../../../../src/platform/paths.js";
import { createSyncFixture, type SyncFixture } from "../../../helpers/git-fixture.js";

const prov = { source: "import:test", addedAt: "2026-11-30T00:00:00Z" };
const FLOOR: FloorRule[] = [
	{ id: "rm-root", kind: "rm-root", pattern: "rm -rf /", provenance: prov },
	{ id: "fp", kind: "force-push-main", pattern: "git push --force main", provenance: prov },
	{ id: "ssh", kind: "ssh-destructive", pattern: "ssh zfs destroy", provenance: prov },
];

function policy(allow: string[] = ["Bash(ls:*)", "Bash(ls:*)", "Bash(rm -rf /)"]): Policy {
	return {
		rules: [],
		permissions: { posture: "no-prompts", allow, denyFloor: FLOOR },
		mcp: [],
		skills: [],
		hooks: [],
		machines: [],
		tombstones: [],
	} as unknown as Policy;
}

const ctx = (home: string) => ({ machine: null, home, os: "linux" as NodeJS.Platform });

let fx: SyncFixture;
let prevXdg: string | undefined;
beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["claude"] });
	prevXdg = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = path.join(fx.home, "state");
});
afterEach(async () => {
	if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = prevXdg;
	await fx.cleanup();
});

describe("renderClaudePermissions", () => {
	it("renders the non-prompting mode, union allow, floor deny, empty ask and the hook", () => {
		const r = renderClaudePermissions(policy(), ctx(fx.home));
		expect(r.unsupported).toEqual([]);
		expect(r.files).toHaveLength(1);
		const f = r.files[0];
		expect(f?.path).toBe(path.join(fx.home, ".claude", "settings.json"));
		expect(f?.format).toBe("json");
		expect(f?.owned).toEqual(["permissions", "hooks"]);
		const next = f?.next as {
			permissions: { defaultMode: string; allow: string[]; deny: string[]; ask: string[] };
			hooks: { PreToolUse: unknown[] };
		};
		expect(next.permissions.defaultMode).toBe("bypassPermissions");
		expect(CLAUDE_NON_PROMPTING_MODE).toBe("bypassPermissions");
		expect(next.permissions.allow).toEqual(["Bash(ls:*)"]);
		expect(next.permissions.ask).toEqual([]);
		expect(next.permissions.deny).toContain("Bash(rm -rf /)");
		expect(JSON.stringify(next.hooks.PreToolUse)).toContain("ai-sync hook deny-floor");
	});

	it("does not deny ordinary recursive deletes and drops floor-overlapping allows", () => {
		const next = renderClaudePermissions(policy(), ctx(fx.home)).files[0]?.next as {
			permissions: { allow: string[]; deny: string[] };
		};
		expect(next.permissions.deny.some((d) => d.includes("/*"))).toBe(false);
		expect(next.permissions.allow).not.toContain("Bash(rm -rf /)");
	});

	it("maps every floor kind to at least one deny pattern", () => {
		for (const rule of FLOOR) {
			const out = toClaudeDeny(rule);
			expect(out.length).toBeGreaterThan(0);
			expect(out.every((e) => /^Bash\(.+\)$/.test(e))).toBe(true);
		}
		expect(toClaudeDeny(FLOOR[1] as FloorRule)).toContain("Bash(git push --force origin main:*)");
		expect(toClaudeDeny(FLOOR[2] as FloorRule)).toContain("Bash(ssh *zfs destroy*)");
	});

	it("deduplicates deny entries across rules of the same kind", () => {
		const dup = { ...(FLOOR[0] as FloorRule), id: "rm-root-2" };
		const p = policy();
		p.permissions.denyFloor = [FLOOR[0] as FloorRule, dup];
		const next = renderClaudePermissions(p, ctx(fx.home)).files[0]?.next as {
			permissions: { deny: string[] };
		};
		expect(new Set(next.permissions.deny).size).toBe(next.permissions.deny.length);
	});
});

describe("writeOwned with the Claude render", () => {
	const backupRoot = () => path.join(getStateDir(), "backups", "policy", "ts", "claude");

	async function apply(): Promise<string> {
		const f = renderClaudePermissions(policy(), ctx(fx.home)).files[0];
		if (f === undefined) throw new Error("no file");
		await writeOwned({
			file: f.path,
			format: f.format,
			owned: f.owned,
			next: f.next,
			backupRoot: backupRoot(),
			merge: f.merge,
		});
		return f.path;
	}

	it("keeps model, other permission keys and foreign hooks; replaces ask", async () => {
		const file = path.join(fx.home, ".claude", "settings.json");
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(
			file,
			JSON.stringify({
				model: "opus",
				permissions: {
					defaultMode: "default",
					ask: ["Bash(git push:*)"],
					additionalDirectories: ["/x"],
				},
				hooks: {
					PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "lint.sh" }] }],
					Stop: [{ hooks: [{ type: "command", command: "bye.sh" }] }],
				},
			}),
		);
		await apply();
		const out = JSON.parse(await fs.readFile(file, "utf8"));
		expect(out.model).toBe("opus");
		expect(out.permissions.defaultMode).toBe("bypassPermissions");
		expect(out.permissions.ask).toEqual([]);
		expect(out.permissions.additionalDirectories).toEqual(["/x"]);
		expect(out.hooks.Stop).toHaveLength(1);
		expect(out.hooks.PreToolUse).toHaveLength(2);
		expect(out.hooks.PreToolUse[0].matcher).toBe("Edit");
	});

	it("is idempotent and does not duplicate the hook", async () => {
		const file = await apply();
		const first = await fs.readFile(file, "utf8");
		await apply();
		expect(await fs.readFile(file, "utf8")).toBe(first);
		expect(JSON.parse(first).hooks.PreToolUse).toHaveLength(1);
	});

	it("creates settings.json when absent", async () => {
		const file = await apply();
		expect(JSON.parse(await fs.readFile(file, "utf8")).permissions.defaultMode).toBe(
			"bypassPermissions",
		);
	});
});

describe("claudeSettingsMerge", () => {
	const next = renderClaudePermissions(policy(), ctx("/h")).files[0]?.next;

	it("replaces an old ai-sync hook (marker or command) in a mixed group", () => {
		const cur = JSON.stringify({
			hooks: {
				PreToolUse: [
					{
						matcher: "Bash",
						hooks: [
							{ type: "command", command: "keep.sh" },
							{ type: "command", command: "ai-sync hook deny-floor --old" },
						],
					},
					{ matcher: "Bash", hooks: [{ type: "command", command: "x", _aiSync: "deny-floor" }] },
				],
			},
		});
		const out = JSON.parse(claudeSettingsMerge(cur, next));
		const cmds = out.hooks.PreToolUse.flatMap((g: { hooks: { command: string }[] }) =>
			g.hooks.map((h) => h.command),
		);
		expect(cmds).toEqual(["keep.sh", "ai-sync hook deny-floor"]);
	});

	it("rejects non-object permissions or hooks", () => {
		expect(() => claudeSettingsMerge(`{"permissions":[]}`, next)).toThrow();
		expect(() => claudeSettingsMerge(`{"hooks":[]}`, next)).toThrow();
		expect(() => claudeSettingsMerge(`{"hooks":{"PreToolUse":{}}}`, next)).toThrow();
	});
});
