import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ALL_ENVIRONMENTS } from "../../../src/core/environment.js";
import { Policy } from "../../../src/core/policy/schema.js";
import { planSkillExposure } from "../../../src/core/policy/skills.js";
import {
	applySkillExposure,
	diffSkillExposure,
	proveSkillLoaded,
} from "../../../src/core/policy/skills-apply.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

let fx: SyncFixture;
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "XDG_CONFIG_HOME", "CODEX_HOME"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(async () => {
	fx = await createSyncFixture();
	saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
	for (const k of ENV_KEYS) delete process.env[k];
	process.env.HOME = fx.home;
});
afterEach(async () => {
	for (const k of ENV_KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	await fx.cleanup();
});

const prov = { source: "import:test", addedAt: "2026-12-01T00:00:00Z" };
const SKILL_MD = "---\nname: demo\n---\n";

function plan() {
	const skills = [
		{ id: "demo", provenance: prov, kind: "path", location: "/x", harnesses: ["all"] },
	];
	const p = Policy.parse({
		...{ rules: [], mcp: [], hooks: [], machines: [], tombstones: [], skills },
		permissions: { posture: "no-prompts", allow: [], denyFloor: [] },
	});
	return planSkillExposure(p, fx.home, ALL_ENVIRONMENTS);
}

async function write(file: string, text: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, text);
}

async function setup(): Promise<void> {
	await write(path.join(fx.home, ".agents/skills/demo/SKILL.md"), SKILL_MD);
	for (const d of [".claude", ".pi/agent", ".codex", ".config/opencode"])
		await fs.mkdir(path.join(fx.home, d), { recursive: true });
}

const claudeT = () => path.join(fx.home, ".claude/skills/demo");
const piT = () => path.join(fx.home, ".pi/agent/skills/demo");

describe("applySkillExposure", () => {
	it("links claude, copies into pi, and diff shows 4 proven items", async () => {
		await setup();
		const r = await applySkillExposure(plan());
		expect(r.changed.sort()).toEqual(["claude:demo", "pi:demo"]);
		expect((await fs.lstat(claudeT())).isSymbolicLink()).toBe(true);
		const items = await diffSkillExposure(plan(), fx.home);
		expect(items).toHaveLength(4);
		expect(items.every((i) => i.status === "in-sync" && i.path === "skill:demo")).toBe(true);
	});

	it("leaves a locally edited copy byte-identical and reports a conflict", async () => {
		await setup();
		await write(path.join(piT(), "SKILL.md"), "---\nname: demo\n---\nLOCAL EDIT\n");
		await write(path.join(claudeT(), "SKILL.md"), "mine");
		const r = await applySkillExposure(plan());
		expect(r.conflicts.sort()).toEqual(["claude:demo", "pi:demo"]);
		expect(await fs.readFile(path.join(piT(), "SKILL.md"), "utf8")).toContain("LOCAL EDIT");
	});

	it("replaces a byte-identical duplicate with a link", async () => {
		await setup();
		await fs.cp(path.join(fx.home, ".agents/skills/demo"), claudeT(), { recursive: true });
		expect((await applySkillExposure(plan())).changed).toContain("claude:demo");
		expect((await fs.lstat(claudeT())).isSymbolicLink()).toBe(true);
		expect(await fs.readdir(path.dirname(claudeT()))).toEqual(["demo"]);
	});

	it("never follows symlinks inside a local copy or the source", async () => {
		await setup();
		const outside = path.join(fx.home, "outside");
		await fs.mkdir(outside);
		await fs.mkdir(piT(), { recursive: true });
		await fs.symlink(outside, path.join(piT(), "evil"), "dir");
		const r = await applySkillExposure(plan());
		expect(r.conflicts).toContain("pi:demo");
		await fs.rm(piT(), { recursive: true });
		await fs.symlink(outside, path.join(fx.home, ".agents/skills/demo/link"), "dir");
		const r2 = await applySkillExposure(plan());
		expect(r2.changed).not.toContain("pi:demo");
	});

	it("terminates on symlink loops and does not escape", async () => {
		await setup();
		await fs.mkdir(piT(), { recursive: true });
		await fs.symlink(piT(), path.join(piT(), "loop"), "dir");
		await fs.mkdir(path.dirname(claudeT()), { recursive: true });
		await fs.symlink(claudeT(), claudeT());
		const r = await applySkillExposure(plan());
		expect(r.conflicts.sort()).toEqual(["claude:demo", "pi:demo"]);
		expect((await fs.lstat(claudeT())).isSymbolicLink()).toBe(true);
	});

	it("refuses a symlinked skills dir and skips harnesses without a config dir", async () => {
		await setup();
		const elsewhere = path.join(fx.home, "elsewhere");
		await fs.mkdir(elsewhere);
		await fs.symlink(elsewhere, path.join(fx.home, ".claude/skills"), "dir");
		await fs.rm(path.join(fx.home, ".pi"), { recursive: true });
		const r = await applySkillExposure(plan());
		expect(r.conflicts).toEqual(["claude:demo"]);
		expect(r.skipped).toEqual(["pi:demo"]);
	});
});

describe("proveSkillLoaded", () => {
	it("proves exposed skills and rejects wrong names, missing files and escapes", async () => {
		await setup();
		await applySkillExposure(plan());
		for (const h of ["claude", "codex", "opencode", "pi"] as const) {
			expect(await proveSkillLoaded(h, "demo", fx.home)).toBe("proven");
		}
		await write(path.join(fx.home, ".agents/skills/demo/SKILL.md"), "no frontmatter");
		expect(await proveSkillLoaded("codex", "demo", fx.home)).toBe("unproven");
	});

	it("rejects a SKILL.md that links outside the skills roots and never executes content", async () => {
		await setup();
		const marker = path.join(fx.home, "ran");
		await write(path.join(fx.home, "evil/SKILL.md"), `---\nname: demo\n---\n$(touch ${marker})`);
		await fs.mkdir(piT(), { recursive: true });
		await fs.symlink(path.join(fx.home, "evil/SKILL.md"), path.join(piT(), "SKILL.md"));
		expect(await proveSkillLoaded("pi", "demo", fx.home)).toBe("unproven");
		await fs.rm(path.join(piT(), "SKILL.md"));
		await fs.symlink(path.join(piT(), "SKILL.md"), path.join(piT(), "SKILL.md"));
		expect(await proveSkillLoaded("pi", "demo", fx.home)).toBe("unproven");
		await expect(fs.stat(marker)).rejects.toThrow();
	});
});
