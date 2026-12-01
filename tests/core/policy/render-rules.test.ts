import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadPolicy } from "../../../src/core/policy/load.js";
import { RenderError, renderRules, rulesTargetFor } from "../../../src/core/policy/render-rules.js";
import type { HarnessId, MachineFile, Policy } from "../../../src/core/policy/schema.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const PROV = "provenance: { source: 'import:claude', addedAt: '2026-11-30T00:00:00Z' }";

let fx: SyncFixture;

async function put(rel: string, content: string): Promise<void> {
	const file = path.join(fx.repoDir, "policy", rel);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
}

async function ruleFile(
	name: string,
	id: string,
	body: string,
	extra = "harnesses: [all]",
): Promise<void> {
	await put(`rules/${name}.md`, `---\nid: ${id}\n${extra}\n${PROV}\n---\n${body}\n`);
}

async function load(host = "box"): Promise<{ policy: Policy; machine: MachineFile | null }> {
	const r = await loadPolicy(fx.repoDir, host);
	if (r.kind !== "loaded") throw new Error("expected loaded policy");
	return { policy: r.policy, machine: r.machine };
}

const ctx = () => ({ home: fx.home, os: "linux" as NodeJS.Platform });

function render(
	p: Policy,
	h: HarnessId,
	m: MachineFile | null,
	c: { home: string; os: NodeJS.Platform } = ctx(),
) {
	return renderRules(p, h, m, c);
}

beforeEach(async () => {
	fx = await createSyncFixture();
});
afterEach(async () => {
	await fx.cleanup();
});

describe("rulesTargetFor", () => {
	it("maps claude to CLAUDE.md and the rest to AGENTS.md", () => {
		expect(rulesTargetFor("claude")).toBe("CLAUDE.md");
		for (const h of ["codex", "opencode", "pi"] as const) {
			expect(rulesTargetFor(h)).toBe("AGENTS.md");
		}
	});
});

describe("renderRules", () => {
	it("renders claude-only fragments to claude and not to pi", async () => {
		await ruleFile("10-all", "shared", "Shared rule text.");
		await ruleFile("90-claude", "claude-deleg", "Delegate to subagents.", "harnesses: [claude]");
		const { policy } = await load();

		const claude = render(policy, "claude", null);
		const pi = render(policy, "pi", null);

		expect(claude.relPath).toBe("CLAUDE.md");
		expect(claude.harness).toBe("claude");
		expect(claude.content).toContain("Delegate to subagents.");
		expect(pi.relPath).toBe("AGENTS.md");
		expect(pi.content).toContain("Shared rule text.");
		expect(pi.content).not.toContain("Delegate to subagents.");
	});

	it("wraps every rendered fragment in ai-sync:rule markers and keeps load order", async () => {
		await ruleFile("10-a", "alpha", "First.");
		await ruleFile("20-b", "beta.v2", "Second.");
		const { policy } = await load();
		const out = render(policy, "codex", null).content;

		expect(out).toBe(
			"<!-- ai-sync:rule alpha -->\nFirst.\n<!-- /ai-sync:rule -->\n\n" +
				"<!-- ai-sync:rule beta.v2 -->\nSecond.\n<!-- /ai-sync:rule -->\n",
		);
	});

	it("substitutes {{HOME}} with the fixture home", async () => {
		await ruleFile("50-herdr", "herdr", "Read {{HOME}}/.claude/skills/herdr-open/SKILL.md now.");
		const { policy } = await load();
		const out = render(policy, "claude", null).content;
		expect(out).toContain(`Read ${fx.home}/.claude/skills/herdr-open/SKILL.md now.`);
		expect(out).not.toContain("{{HOME}}");
	});

	it("substitutes machine variables and never leaks another machine's values", async () => {
		await ruleFile("50-x", "scratch", "Use {{SCRATCH}} for temp.");
		await put("machines/box.yaml", "hostname: box\nvariables: { SCRATCH: /data/box }\n");
		await put("machines/other.yaml", "hostname: other\nvariables: { SCRATCH: /secret/other }\n");
		const { policy, machine } = await load("box");
		const out = render(policy, "pi", machine).content;
		expect(out).toContain("Use /data/box for temp.");
		expect(out).not.toContain("/secret/other");
	});

	it("treats substituted values as literal (no re-expansion, no $ patterns)", async () => {
		await ruleFile("50-x", "lit", "Cost {{PRICE}} and {{HOME}}.");
		await put("machines/box.yaml", "hostname: box\nvariables: { PRICE: '$& {{HOME}}' }\n");
		const { policy, machine } = await load("box");
		const out = render(policy, "pi", machine).content;
		expect(out).toContain("Cost $& {{HOME}} and");
	});

	it("throws RenderError naming the rule and variable for an unknown {{VAR}}", async () => {
		await ruleFile("50-x", "needs-var", "Path is {{NOPE}}.");
		const { policy } = await load();
		const run = () => render(policy, "claude", null);
		expect(run).toThrow(RenderError);
		expect(run).toThrow(/needs-var/);
		expect(run).toThrow(/NOPE/);
	});

	it("ignores unknown variables in fragments not rendered for the harness", async () => {
		await ruleFile("50-x", "claude-only", "Path {{NOPE}}.", "harnesses: [claude]");
		const { policy } = await load();
		expect(render(policy, "pi", null).content).toBe("");
	});

	it("filters by os", async () => {
		await ruleFile("10-mac", "mac-only", "Mac stuff.", "harnesses: [all]\nos: [darwin]");
		await ruleFile("20-any", "any-os", "Everywhere.");
		const { policy } = await load();
		const linux = render(policy, "claude", null, { home: fx.home, os: "linux" }).content;
		const mac = render(policy, "claude", null, { home: fx.home, os: "darwin" }).content;
		expect(linux).not.toContain("Mac stuff.");
		expect(linux).toContain("Everywhere.");
		expect(mac).toContain("Mac stuff.");
	});

	it("throws RenderError naming both ids for a duplicated paragraph", async () => {
		await ruleFile("10-a", "first", "Intro.\n\nNever commit to  main.\n");
		await ruleFile("20-b", "second", "Other.\n\nnever commit to main.");
		const { policy } = await load();
		const run = () => render(policy, "claude", null);
		expect(run).toThrow(RenderError);
		expect(run).toThrow(/first/);
		expect(run).toThrow(/second/);
	});

	it("detects duplicates that only appear after substitution", async () => {
		await ruleFile("10-a", "a", "Work in {{HOME}}.");
		await ruleFile("20-b", "b", `Work in ${"/same/home"}.`);
		const { policy } = await load();
		expect(() => render(policy, "pi", null, { home: "/same/home", os: "linux" })).toThrow(
			/"a".*"b"|a.*b/s,
		);
	});

	it("does not flag duplicates across fragments that never share a harness", async () => {
		await ruleFile("10-a", "a", "Same paragraph.", "harnesses: [claude]");
		await ruleFile("20-b", "b", "Same paragraph.", "harnesses: [pi]");
		const { policy } = await load();
		expect(render(policy, "claude", null).content).toContain("Same paragraph.");
		expect(render(policy, "pi", null).content).toContain("Same paragraph.");
	});

	it("allows repeated headings but flags a paragraph repeated inside one fragment", async () => {
		await ruleFile("10-a", "a", "## Notes\n\nOne.");
		await ruleFile("20-b", "b", "## Notes\n\nTwo.");
		const { policy } = await load();
		expect(render(policy, "claude", null).content).toContain("Two.");

		await ruleFile("30-c", "c", "Dup para.\n\nDup para.");
		const again = (await load()).policy;
		expect(() => render(again, "claude", null)).toThrow(RenderError);
	});

	it("rejects bodies that contain ai-sync:rule markers", async () => {
		await ruleFile("10-a", "a", "text\n<!-- ai-sync:rule evil -->\nmore");
		const { policy } = await load();
		expect(() => render(policy, "claude", null)).toThrow(/marker/i);
	});

	it("normalizes CRLF and surrounding whitespace in bodies", async () => {
		await ruleFile("10-a", "a", "\n\nLine one.\r\nLine two.\n\n\n");
		const { policy } = await load();
		expect(render(policy, "claude", null).content).toBe(
			"<!-- ai-sync:rule a -->\nLine one.\nLine two.\n<!-- /ai-sync:rule -->\n",
		);
	});

	it("renders empty content when no fragment applies", async () => {
		await ruleFile("10-a", "a", "x", "harnesses: [claude]");
		const { policy } = await load();
		expect(render(policy, "codex", null).content).toBe("");
	});

	it("is deterministic", async () => {
		await ruleFile("10-a", "a", "One.");
		await ruleFile("20-b", "b", "Two.");
		const { policy } = await load();
		expect(render(policy, "opencode", null)).toEqual(render(policy, "opencode", null));
	});
});
