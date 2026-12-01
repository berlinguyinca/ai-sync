import { describe, expect, it } from "vitest";
import {
	FloorRule,
	HarnessId,
	HookDef,
	HookEvent,
	MachineFile,
	McpServer,
	Permissions,
	Policy,
	Provenance,
	RuleFrontmatter,
	SkillSource,
	Tombstone,
	type Unsupported,
} from "../../../src/core/policy/schema.js";

const provenance = { source: "import:claude", addedAt: "2026-11-30T12:00:00Z" };

describe("HarnessId", () => {
	it("lists exactly the four supported harnesses", () => {
		expect(HarnessId.options).toEqual(["claude", "codex", "opencode", "pi"]);
	});
	it("rejects antigravity", () => {
		expect(HarnessId.safeParse("antigravity").success).toBe(false);
	});
});

describe("Provenance", () => {
	it("accepts source + addedAt and optional machine", () => {
		expect(Provenance.safeParse(provenance).success).toBe(true);
		expect(Provenance.safeParse({ ...provenance, machine: "mac1" }).success).toBe(true);
	});
	it("rejects non-ISO addedAt and unknown keys", () => {
		expect(Provenance.safeParse({ ...provenance, addedAt: "yesterday" }).success).toBe(false);
		expect(Provenance.safeParse({ ...provenance, extra: 1 }).success).toBe(false);
	});
	it("rejects empty source", () => {
		expect(Provenance.safeParse({ ...provenance, source: "" }).success).toBe(false);
	});
});

describe("RuleFrontmatter", () => {
	const ok = { id: "10-workflow", provenance, harnesses: ["all"] };
	it("accepts all and harness lists with optional os", () => {
		expect(RuleFrontmatter.safeParse(ok).success).toBe(true);
		expect(
			RuleFrontmatter.safeParse({ ...ok, harnesses: ["claude", "pi"], os: ["darwin"] }).success,
		).toBe(true);
	});
	it("rejects bad id, empty harnesses, unknown harness, unknown os", () => {
		expect(RuleFrontmatter.safeParse({ ...ok, id: "Bad Id" }).success).toBe(false);
		expect(RuleFrontmatter.safeParse({ ...ok, harnesses: [] }).success).toBe(false);
		expect(RuleFrontmatter.safeParse({ ...ok, harnesses: ["antigravity"] }).success).toBe(false);
		expect(RuleFrontmatter.safeParse({ ...ok, os: ["beos"] }).success).toBe(false);
	});
	it("rejects missing provenance", () => {
		expect(RuleFrontmatter.safeParse({ id: "x", harnesses: ["all"] }).success).toBe(false);
	});
});

describe("FloorRule and Permissions", () => {
	const floor = { id: "no-rm-root", provenance, kind: "rm-root", pattern: "rm -rf /" };
	it("accepts valid floor rules and rejects unknown kinds", () => {
		expect(FloorRule.safeParse(floor).success).toBe(true);
		expect(FloorRule.safeParse({ ...floor, kind: "other" }).success).toBe(false);
		expect(FloorRule.safeParse({ ...floor, pattern: "" }).success).toBe(false);
	});
	it("accepts the no-prompts posture", () => {
		const r = Permissions.safeParse({
			posture: "no-prompts",
			allow: ["Bash(git:*)"],
			denyFloor: [floor],
		});
		expect(r.success).toBe(true);
	});
	it("defaults allow and denyFloor to empty", () => {
		const r = Permissions.parse({ posture: "no-prompts" });
		expect(r.allow).toEqual([]);
		expect(r.denyFloor).toEqual([]);
	});
	it("rejects other postures and duplicate floor ids", () => {
		expect(Permissions.safeParse({ posture: "ask" }).success).toBe(false);
		expect(
			Permissions.safeParse({ posture: "no-prompts", denyFloor: [floor, floor] }).success,
		).toBe(false);
	});
});

describe("McpServer", () => {
	const stdio = {
		id: "context7",
		provenance,
		transport: "stdio",
		command: "npx",
		args: ["-y", "ctx"],
		env: ["CONTEXT7_API_KEY"],
	};
	it("accepts stdio with command and env names", () => {
		expect(McpServer.safeParse(stdio).success).toBe(true);
	});
	it("accepts http with url and defaults env to []", () => {
		const r = McpServer.parse({
			id: "s",
			provenance,
			transport: "http",
			url: "https://x.test/mcp",
		});
		expect(r.env).toEqual([]);
	});
	it("rejects a literal secret value in env", () => {
		expect(McpServer.safeParse({ ...stdio, env: ["sk-abc123def456"] }).success).toBe(false);
		expect(McpServer.safeParse({ ...stdio, env: ["KEY=value"] }).success).toBe(false);
	});
	it("rejects env given as a name->value map", () => {
		expect(McpServer.safeParse({ ...stdio, env: { API_KEY: "sk-abc" } }).success).toBe(false);
	});
	it("rejects lowercase env names", () => {
		expect(McpServer.safeParse({ ...stdio, env: ["api_key"] }).success).toBe(false);
	});
	it("requires command for stdio and url for http/sse", () => {
		expect(McpServer.safeParse({ ...stdio, command: undefined }).success).toBe(false);
		expect(McpServer.safeParse({ id: "s", provenance, transport: "sse" }).success).toBe(false);
	});
	it("rejects url on stdio and command on http", () => {
		expect(McpServer.safeParse({ ...stdio, url: "https://x.test" }).success).toBe(false);
		expect(
			McpServer.safeParse({
				id: "s",
				provenance,
				transport: "http",
				url: "https://x.test",
				command: "x",
			}).success,
		).toBe(false);
	});
	it("rejects a url with embedded credentials", () => {
		expect(
			McpServer.safeParse({ id: "s", provenance, transport: "http", url: "https://u:p@x.test" })
				.success,
		).toBe(false);
	});
});

describe("SkillSource", () => {
	const ok = {
		id: "superpowers",
		provenance,
		kind: "git",
		location: "https://github.com/obra/superpowers",
		harnesses: ["claude", "codex"],
	};
	it("accepts git and path sources", () => {
		expect(SkillSource.safeParse(ok).success).toBe(true);
		expect(
			SkillSource.safeParse({ ...ok, kind: "path", location: "{{HOME}}/skills" }).success,
		).toBe(true);
	});
	it("accepts optional ref and names", () => {
		expect(SkillSource.safeParse({ ...ok, ref: "v1.0.0", names: ["a", "b"] }).success).toBe(true);
	});
	it("rejects unknown kind, empty harnesses, credentialed git url", () => {
		expect(SkillSource.safeParse({ ...ok, kind: "npm" }).success).toBe(false);
		expect(SkillSource.safeParse({ ...ok, harnesses: [] }).success).toBe(false);
		expect(SkillSource.safeParse({ ...ok, location: "https://tok:x@github.com/a/b" }).success).toBe(
			false,
		);
	});
});

describe("HookDef and HookEvent", () => {
	it("HookEvent lists the five events", () => {
		expect(HookEvent.options).toEqual([
			"session_start",
			"pre_tool",
			"post_tool",
			"stop",
			"user_prompt",
		]);
	});
	const ok = {
		id: "deny-floor",
		provenance,
		event: "pre_tool",
		command: "ai-sync hook deny-floor",
		matcher: "Bash",
		harnesses: ["claude"],
	};
	it("accepts a valid hook, matcher optional, harnesses default to all", () => {
		expect(HookDef.safeParse(ok).success).toBe(true);
		const r = HookDef.parse({ ...ok, matcher: undefined, harnesses: undefined });
		expect(r.harnesses).toEqual(["all"]);
	});
	it("rejects unknown event and empty command", () => {
		expect(HookDef.safeParse({ ...ok, event: "boot" }).success).toBe(false);
		expect(HookDef.safeParse({ ...ok, command: " " }).success).toBe(false);
	});
});

describe("MachineFile", () => {
	it("accepts variables and hook gates", () => {
		const r = MachineFile.safeParse({
			hostname: "mac1",
			variables: { HOME: "/Users/me" },
			hooks: { "herdr-notify": false },
		});
		expect(r.success).toBe(true);
	});
	it("defaults variables and hooks to empty", () => {
		const r = MachineFile.parse({ hostname: "mac1" });
		expect(r.variables).toEqual({});
		expect(r.hooks).toEqual({});
	});
	it("rejects bad hostname and bad variable names", () => {
		expect(MachineFile.safeParse({ hostname: "" }).success).toBe(false);
		expect(MachineFile.safeParse({ hostname: "a/b" }).success).toBe(false);
		expect(MachineFile.safeParse({ hostname: "m", variables: { "bad name": "x" } }).success).toBe(
			false,
		);
	});
});

describe("Tombstone", () => {
	const ok = {
		id: "80-ingested-foo",
		contentHash: "a".repeat(64),
		deletedAt: "2026-11-30T12:00:00Z",
		machine: "mac1",
	};
	it("accepts valid tombstones", () => {
		expect(Tombstone.safeParse(ok).success).toBe(true);
	});
	it("rejects non-hex hash and bad date", () => {
		expect(Tombstone.safeParse({ ...ok, contentHash: "zz" }).success).toBe(false);
		expect(Tombstone.safeParse({ ...ok, deletedAt: "x" }).success).toBe(false);
	});
});

describe("Policy", () => {
	it("parses an empty policy shape", () => {
		const r = Policy.safeParse({
			rules: [],
			permissions: { posture: "no-prompts", allow: [], denyFloor: [] },
			mcp: [],
			skills: [],
			hooks: [],
			machines: [],
			tombstones: [],
		});
		expect(r.success).toBe(true);
	});
	it("Unsupported is a plain type usable by renderers", () => {
		const u: Unsupported = { harness: "pi", id: "x", reason: "n/a" };
		expect(u.harness).toBe("pi");
	});
});
