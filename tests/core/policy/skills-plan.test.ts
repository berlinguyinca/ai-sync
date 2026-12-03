import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ClaudeEnvironment,
	CodexEnvironment,
	type Environment,
	OpenCodeEnvironment,
	PiEnvironment,
} from "../../../src/core/environment.js";
import { Policy, type SkillSource } from "../../../src/core/policy/schema.js";
import {
	planSkillExposure,
	SKILL_MECHANISMS,
	SkillPlanError,
} from "../../../src/core/policy/skills.js";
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

function skill(over: Partial<SkillSource> & { id: string }): SkillSource {
	return {
		provenance: prov,
		kind: "path",
		location: "/somewhere",
		harnesses: ["all"],
		...over,
	} as SkillSource;
}

function policy(skills: SkillSource[]): Policy {
	return Policy.parse({
		rules: [],
		permissions: { posture: "no-prompts", allow: [], denyFloor: [] },
		mcp: [],
		skills,
		hooks: [],
		machines: [],
		tombstones: [],
	});
}

const envs = (): Environment[] => [
	new ClaudeEnvironment(),
	new CodexEnvironment(),
	new OpenCodeEnvironment(),
	new PiEnvironment(),
];

describe("planSkillExposure", () => {
	it("plans 2 skills x 4 harnesses as 8 entries sourced from ~/.agents/skills", () => {
		const p = policy([skill({ id: "alpha" }), skill({ id: "beta" })]);
		const plan = planSkillExposure(p, fx.home, envs());
		expect(plan).toHaveLength(8);
		const root = path.join(fx.home, ".agents", "skills") + path.sep;
		for (const e of plan) expect(e.source.startsWith(root)).toBe(true);
		expect(plan.filter((e) => e.harness === "pi").every((e) => e.mechanism === "copy")).toBe(true);
		expect(plan.filter((e) => e.harness === "pi")).toHaveLength(2);
	});

	it("uses the documented mechanism per harness with targets", () => {
		const plan = planSkillExposure(policy([skill({ id: "alpha" })]), fx.home, envs());
		const by = Object.fromEntries(plan.map((e) => [e.harness, e]));
		const src = path.join(fx.home, ".agents", "skills", "alpha");
		expect(by.claude).toMatchObject({
			mechanism: "symlink",
			target: path.join(fx.home, ".claude", "skills", "alpha"),
			source: src,
		});
		expect(by.codex).toMatchObject({ mechanism: "native-shared", target: src });
		expect(by.opencode).toMatchObject({ mechanism: "native-shared", target: src });
		expect(by.pi).toMatchObject({
			mechanism: "copy",
			target: path.join(fx.home, ".pi", "agent", "skills", "alpha"),
		});
		expect(Object.keys(SKILL_MECHANISMS).sort()).toEqual(["claude", "codex", "opencode", "pi"]);
	});

	it("expands `names` into one skill each, in order, ignoring the item id", () => {
		const plan = planSkillExposure(
			policy([skill({ id: "bundle", names: ["x", "y"], harnesses: ["claude"] })]),
			fx.home,
			envs(),
		);
		expect(plan.map((e) => e.skill)).toEqual(["x", "y"]);
	});

	it("honours an explicit harness subset", () => {
		const plan = planSkillExposure(
			policy([skill({ id: "alpha", harnesses: ["pi", "claude"] })]),
			fx.home,
			envs(),
		);
		expect(plan.map((e) => e.harness)).toEqual(["claude", "pi"]);
	});

	it("downgrades symlink to copy when the env does not follow external symlinks", () => {
		const strictClaude: Environment = Object.assign(new ClaudeEnvironment(), {
			followExternalSymlinks: () => false,
		});
		const plan = planSkillExposure(
			policy([skill({ id: "alpha", harnesses: ["claude"] })]),
			fx.home,
			[strictClaude],
		);
		expect(plan[0]?.mechanism).toBe("copy");
	});

	it("throws when a listed harness has no matching environment", () => {
		const only = envs().filter((e) => e.id !== "pi");
		expect(() => planSkillExposure(policy([skill({ id: "alpha" })]), fx.home, only)).toThrow(
			SkillPlanError,
		);
	});

	it.each([
		["a/b"],
		["a\\b"],
		[".."],
		["."],
		["../evil"],
		["a\0b"],
		["Upper"],
	])("rejects escaping or invalid skill name %j", (name) => {
		const p = policy([skill({ id: "alpha", names: [name], harnesses: ["claude"] })]);
		expect(() => planSkillExposure(p, fx.home, envs())).toThrow(SkillPlanError);
	});

	it("rejects the same skill name from two sources", () => {
		const p = policy([
			skill({ id: "one", names: ["dup"], harnesses: ["claude"] }),
			skill({ id: "two", names: ["dup"], harnesses: ["claude"] }),
		]);
		expect(() => planSkillExposure(p, fx.home, envs())).toThrow(/one.*two/);
	});

	it("rejects the same name from different sources even for different harnesses", () => {
		const p = policy([
			skill({ id: "one", names: ["dup"], harnesses: ["claude"] }),
			skill({ id: "two", names: ["dup"], harnesses: ["pi"] }),
		]);
		expect(() => planSkillExposure(p, fx.home, envs())).toThrow(/one.*two.*dup|dup.*one.*two/);
	});

	it("rejects one source listing the same name twice", () => {
		const p = policy([skill({ id: "one", names: ["dup", "dup"], harnesses: ["claude"] })]);
		expect(() => planSkillExposure(p, fx.home, envs())).toThrow(SkillPlanError);
	});

	it("is pure: repeated calls give equal output", () => {
		const p = policy([skill({ id: "one" }), skill({ id: "two" })]);
		expect(planSkillExposure(p, fx.home, envs())).toEqual(planSkillExposure(p, fx.home, envs()));
	});

	it("accepts foo..bar but rejects .hidden and A", () => {
		const ok = policy([skill({ id: "x", names: ["foo..bar"], harnesses: ["claude"] })]);
		expect(planSkillExposure(ok, fx.home, envs())[0]?.skill).toBe("foo..bar");
		for (const n of [".hidden", "A"]) {
			const bad = policy([skill({ id: "x", names: [n], harnesses: ["claude"] })]);
			expect(() => planSkillExposure(bad, fx.home, envs())).toThrow(SkillPlanError);
		}
	});

	it("returns an empty plan for no skills", () => {
		expect(planSkillExposure(policy([]), fx.home, envs())).toEqual([]);
	});
});
