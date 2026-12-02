import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	importRules,
	normalizeText,
	type RuleSource,
} from "../../../src/core/policy/import-rules.js";
import { loadPolicy } from "../../../src/core/policy/load.js";
import { renderRules } from "../../../src/core/policy/render-rules.js";
import type { Policy } from "../../../src/core/policy/schema.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const run = promisify(execFile);
const NOW = new Date("2026-12-01T00:00:00Z");

let fx: SyncFixture;
let dir: string;

beforeEach(async () => {
	fx = await createSyncFixture();
	dir = path.join(fx.home, "rules");
	await fs.mkdir(dir, { recursive: true });
});
afterEach(async () => {
	await fx.cleanup();
});

async function write(name: string, content: string): Promise<string> {
	const file = path.join(dir, name);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
	return file;
}

const imp = (sources: RuleSource[], existing: Policy | null = null) =>
	importRules(sources, existing, { now: NOW });

const TDD = "## TDD\nWrite the failing test first.\n";
const QUALITY = "## Quality\nLint before commit.\n";

async function commitPolicy(fragments: Awaited<ReturnType<typeof imp>>["fragments"]) {
	const rulesDir = path.join(fx.repoDir, "policy", "rules");
	await fs.mkdir(rulesDir, { recursive: true });
	for (const f of fragments) {
		const fm = f.frontmatter;
		const head = `id: ${fm.id}\nharnesses: [${fm.harnesses.join(", ")}]\nprovenance: { source: '${fm.provenance.source}', addedAt: '${fm.provenance.addedAt}' }`;
		await fs.writeFile(path.join(rulesDir, `${fm.id}.md`), `---\n${head}\n---\n${f.body}\n`);
	}
	await run("git", ["add", "policy"], { cwd: fx.repoDir });
	await run("git", ["commit", "-m", "policy"], { cwd: fx.repoDir });
	const loaded = await loadPolicy(fx.repoDir, "box");
	if (loaded.kind !== "loaded") throw new Error("expected loaded policy");
	return loaded.policy;
}

describe("importRules: includes", () => {
	it("a CLAUDE.md that @-includes AGENTS.md yields each section once", async () => {
		const agents = await write("AGENTS.md", `# Rules\n\n${TDD}\n${QUALITY}`);
		const claude = await write(
			"CLAUDE.md",
			"@AGENTS.md\n@AGENTS.md\n\n## Claude only\nUse subagents.\n",
		);
		const { fragments, report } = await imp([{ harness: "claude", path: claude }]);
		const bodies = fragments.map((f) => f.body);
		expect(bodies.filter((b) => b.includes("Write the failing test first."))).toHaveLength(1);
		expect(bodies.filter((b) => b.includes("Lint before commit."))).toHaveLength(1);
		expect(fragments).toHaveLength(4); // preamble, TDD, Quality, Claude only
		expect(report.duplicatesCollapsed).toEqual([]);
		expect(report.unmapped).toEqual([]);
		expect(agents).toContain("AGENTS.md");
	});

	it("a section in both CLAUDE.md and AGENTS.md gives one fragment with two harnesses", async () => {
		const agents = await write("AGENTS.md", `${TDD}\n${QUALITY}`);
		const claude = await write("CLAUDE.md", "@AGENTS.md\n");
		const { fragments, report } = await imp([
			{ harness: "claude", path: claude },
			{ harness: "codex", path: agents },
		]);
		expect(fragments).toHaveLength(2);
		for (const f of fragments) expect(f.frontmatter.harnesses).toEqual(["claude", "codex"]);
		expect(report.duplicatesCollapsed).toHaveLength(2);
		expect(report.merged).toHaveLength(2);
		expect(report.duplicatesCollapsed[0]).toMatch(/^tdd-[0-9a-f]{8} <- codex /);
	});

	it("survives include cycles and expands each file once", async () => {
		const a = await write("a.md", `## A\nalpha\n@b.md\n`);
		await write("b.md", `## B\nbeta\n@a.md\n@c.md\n@c.md\n`);
		await write("c.md", `## C\ngamma\n`);
		const { fragments } = await imp([{ harness: "pi", path: a }]);
		expect(fragments.map((f) => f.body).sort()).toEqual([
			"## A\nalpha",
			"## B\nbeta",
			"## C\ngamma",
		]);
	});

	it("resolves ~ includes against the fixture home and expands agent-rules sources to all", async () => {
		const savedHome = process.env.HOME;
		process.env.HOME = fx.home;
		try {
			const ruleDir = path.join(fx.home, ".agent-rules");
			await fs.mkdir(ruleDir, { recursive: true });
			await fs.writeFile(path.join(ruleDir, "AGENTS.md"), TDD);
			const claude = await write("CLAUDE.md", "@~/.agent-rules/AGENTS.md\n");
			const { fragments } = await imp([
				{ harness: "claude", path: claude },
				{ harness: "agent-rules", path: path.join(ruleDir, "AGENTS.md") },
			]);
			expect(fragments).toHaveLength(1);
			expect(fragments[0]?.frontmatter.harnesses).toEqual(["all"]);
			expect(fragments[0]?.frontmatter.provenance.source).toBe("import:claude");
		} finally {
			if (savedHome === undefined) delete process.env.HOME;
			else process.env.HOME = savedHome;
		}
	});

	it("keeps unresolved includes as text and reports path-like ones as unmapped", async () => {
		const f = await write("CLAUDE.md", "## X\n@missing/file.md\n@someone\nbody\n");
		const { fragments, report } = await imp([{ harness: "claude", path: f }]);
		expect(fragments[0]?.body).toContain("@missing/file.md");
		expect(fragments[0]?.body).toContain("@someone");
		expect(report.unmapped).toEqual([`${f}: unresolved include @missing/file.md`]);
	});

	it("does not expand includes or split headings inside code fences", async () => {
		await write("other.md", "## Other\nshould not appear\n");
		const f = await write(
			"AGENTS.md",
			"## Fenced\n```sh\n@other.md\n## not a heading\n```\n~~~\n## also not\n~~~\n",
		);
		const { fragments } = await imp([{ harness: "codex", path: f }]);
		expect(fragments).toHaveLength(1);
		expect(fragments[0]?.body).toContain("@other.md");
		expect(fragments[0]?.body).toContain("## not a heading");
	});
});

describe("importRules: de-duplication", () => {
	it("never drops a differing block that shares a heading", async () => {
		const a = await write("CLAUDE.md", "## Delegation\nUse subagents.\n");
		const b = await write("AGENTS.md", "## Delegation\nUse subagents. Never opus.\n");
		const { fragments } = await imp([
			{ harness: "claude", path: a },
			{ harness: "codex", path: b },
		]);
		expect(fragments).toHaveLength(2);
		expect(new Set(fragments.map((f) => f.frontmatter.id)).size).toBe(2);
		for (const f of fragments) expect(f.frontmatter.id).toMatch(/^delegation-[0-9a-f]{8}$/);
	});

	it("collapses whitespace and line-ending noise but not case", async () => {
		const a = await write("a.md", "## Rule\r\nDo   it.  \r\n\r\n\r\n\r\nNow.\r\n");
		const b = await write("b.md", "## Rule\nDo   it.\n\nNow.\n");
		const c = await write("c.md", "## Rule\nDO   it.\n\nNow.\n");
		const { fragments } = await imp([
			{ harness: "claude", path: a },
			{ harness: "codex", path: b },
			{ harness: "pi", path: c },
		]);
		expect(fragments).toHaveLength(2);
		expect(fragments[0]?.frontmatter.harnesses).toEqual(["claude", "codex"]);
		expect(fragments[1]?.frontmatter.harnesses).toEqual(["pi"]);
		expect(normalizeText("a \n\n\n\nb\r\n")).toBe("a\n\nb");
	});

	it("collapses an identical section repeated inside one file", async () => {
		const f = await write("AGENTS.md", `${TDD}\n${TDD}`);
		const { fragments, report } = await imp([{ harness: "codex", path: f }]);
		expect(fragments).toHaveLength(1);
		expect(report.duplicatesCollapsed).toHaveLength(1);
	});

	it("keeps preamble text and builds a valid id for headings without letters", async () => {
		const f = await write("AGENTS.md", "# Title\nIntro line.\n\n## ???\nbody\n");
		const { fragments } = await imp([{ harness: "opencode", path: f }]);
		expect(fragments.map((x) => x.body)).toEqual(["# Title\nIntro line.", "## ???\nbody"]);
		expect(fragments[0]?.frontmatter.id).toMatch(/^title-[0-9a-f]{8}$/);
		expect(fragments[1]?.frontmatter.id).toMatch(/^section-[0-9a-f]{8}$/);
	});
});

describe("importRules: sources", () => {
	it("skips missing sources quietly and reports unreadable ones", async () => {
		const unreadable = path.join(dir, "is-a-dir");
		await fs.mkdir(unreadable);
		const { fragments, report } = await imp([
			{ harness: "claude", path: path.join(dir, "nope.md") },
			{ harness: "pi", path: unreadable },
		]);
		expect(fragments).toEqual([]);
		expect(report.unmapped).toEqual([`${unreadable}: unreadable (EISDIR)`]);
	});
});

describe("importRules: existing policy and idempotence", () => {
	it("re-running import on its own output changes nothing", async () => {
		const agents = await write("AGENTS.md", `# Rules\n\n${TDD}\n${QUALITY}`);
		const claude = await write("CLAUDE.md", `@AGENTS.md\n\n## Claude only\nUse subagents.\n`);
		const sources: RuleSource[] = [
			{ harness: "claude", path: claude },
			{ harness: "codex", path: agents },
		];
		const first = await imp(sources);
		const policy = await commitPolicy(first.fragments);
		const second = await importRules(sources, policy, { now: new Date("2027-01-01T00:00:00Z") });
		expect(second.fragments).toEqual(policy.rules);
		expect(second.report.merged).toEqual([]);
	});

	it("re-importing the rendered (marker-wrapped) files changes nothing", async () => {
		const agents = await write("AGENTS.md", `${TDD}\n${QUALITY}`);
		const first = await imp([{ harness: "codex", path: agents }]);
		const policy = await commitPolicy(first.fragments);
		const rendered = renderRules(policy, "codex", null, { home: fx.home, os: "linux" });
		const out = await write("out/AGENTS.md", rendered.content);
		const again = await imp([{ harness: "codex", path: out }], policy);
		expect(again.fragments).toEqual(policy.rules);
		expect(again.report.merged).toEqual([]);
	});

	it("treats an unclosed marker as plain text", async () => {
		const f = await write("AGENTS.md", "## X\n<!-- ai-sync:rule x-1 -->\nbody\n");
		const { fragments } = await imp([{ harness: "codex", path: f }]);
		expect(fragments).toHaveLength(1);
		expect(fragments[0]?.body).toContain("ai-sync:rule x-1");
	});

	it("existing ids win and harnesses are unioned with new sources", async () => {
		const a = await write("a.md", TDD);
		const first = await imp([{ harness: "claude", path: a }]);
		const policy = await commitPolicy(first.fragments);
		const id = policy.rules[0]?.frontmatter.id;
		const b = await write("b.md", `${TDD}\n${QUALITY}`);
		const next = await imp([{ harness: "pi", path: b }], policy);
		expect(next.fragments).toHaveLength(2);
		expect(next.fragments[0]?.frontmatter.id).toBe(id);
		expect(next.fragments[0]?.frontmatter.harnesses).toEqual(["claude", "pi"]);
		expect(next.fragments[0]?.frontmatter.provenance.source).toBe("import:claude");
		expect(next.report.merged).toContain(id);
		expect(next.report.merged).toHaveLength(2);
		expect(next.fragments[1]?.frontmatter.provenance).toEqual({
			source: "import:pi",
			addedAt: NOW.toISOString(),
		});
		// existing fragments the sources no longer mention are kept (union)
		const kept = await imp([], next.fragments.length ? { ...policy, rules: next.fragments } : null);
		expect(kept.fragments).toHaveLength(2);
	});
});

describe("importRules: include boundaries", () => {
	const GLOBAL =
		"# Global agent rules\n\nApplies everywhere.\n\n## Workflow\nBranch per task.\n\n## Context hygiene\n- warn\n";

	it("keeps an include followed by a # heading apart from the included last section", async () => {
		const agents = await write("AGENTS.md", GLOBAL);
		const claude = await write(
			"CLAUDE.md",
			"@AGENTS.md\n\n# Claude Code additions\n\n## Delegation\nUse subagents.\n",
		);
		const { fragments } = await imp([
			{ harness: "claude", path: claude },
			{ harness: "agent-rules", path: agents },
		]);
		const hygiene = fragments.filter((f) => f.body.includes("- warn"));
		expect(hygiene).toHaveLength(1);
		expect(hygiene[0]?.body).toBe("## Context hygiene\n- warn");
		expect(fragments.some((f) => f.body === "# Claude Code additions")).toBe(true);
		await commitAndRender(fragments);
	});

	it("does not swallow an included preamble into the preceding section", async () => {
		const agents = await write("AGENTS.md", GLOBAL);
		const claude = await write("CLAUDE.md", "## Intro\ntext\n@AGENTS.md\n");
		const { fragments } = await imp([
			{ harness: "claude", path: claude },
			{ harness: "agent-rules", path: agents },
		]);
		expect(fragments.find((f) => f.body.startsWith("## Intro"))?.body).toBe("## Intro\ntext");
		expect(fragments.filter((f) => f.body.includes("Applies everywhere."))).toHaveLength(1);
		await commitAndRender(fragments);
	});

	async function commitAndRender(fragments: Awaited<ReturnType<typeof imp>>["fragments"]) {
		const policy = await commitPolicy(fragments);
		expect(() => renderRules(policy, "claude", null, { home: fx.home, os: "linux" })).not.toThrow();
	}

	it("leaves oversized and binary includes literal and reports them", async () => {
		await write("big.md", `## Big\n${"x".repeat(1024 * 1024 + 1)}\n`);
		await write("bin.md", "## Bin\n\u0000\u0001data\n");
		const f = await write("CLAUDE.md", "## Top\n@big.md\n@bin.md\n");
		const { fragments, report } = await imp([{ harness: "claude", path: f }]);
		expect(fragments).toHaveLength(1);
		expect(fragments[0]?.body).toContain("@big.md");
		expect(report.unmapped).toEqual([
			`${f}: include @big.md is too large or binary`,
			`${f}: include @bin.md is too large or binary`,
		]);
	});
});

describe("importRules: existing policy safety", () => {
	it("does not mutate the caller's existing policy", async () => {
		const a = await write("a.md", TDD);
		const policy = await commitPolicy((await imp([{ harness: "claude", path: a }])).fragments);
		const snapshot = structuredClone(policy);
		const b = await write("b.md", TDD);
		const next = await imp([{ harness: "pi", path: b }], policy);
		expect(policy).toEqual(snapshot);
		expect(next.fragments[0]?.frontmatter.harnesses).toEqual(["claude", "pi"]);
	});

	it("is idempotent against a snapshot taken before the call", async () => {
		const a = await write("a.md", `${TDD}\n${QUALITY}`);
		const sources: RuleSource[] = [{ harness: "claude", path: a }];
		const policy = await commitPolicy((await imp(sources)).fragments);
		const snapshot = structuredClone(policy.rules);
		const again = await imp(sources, policy);
		expect(again.fragments).toEqual(snapshot);
		expect(again.report.merged).toEqual([]);
	});

	it("preserves hand-ordered harnesses and reports no change when nothing is added", async () => {
		const a = await write("a.md", TDD);
		const first = (await imp([{ harness: "claude", path: a }])).fragments;
		const fm = first[0]?.frontmatter;
		if (fm === undefined) throw new Error("no fragment");
		fm.harnesses = ["codex", "claude"];
		const policy = await commitPolicy(first);
		const same = await imp([{ harness: "claude", path: a }], policy);
		expect(same.fragments[0]?.frontmatter.harnesses).toEqual(["codex", "claude"]);
		expect(same.report.merged).toEqual([]);
		const grown = await imp([{ harness: "pi", path: a }], policy);
		expect(grown.fragments[0]?.frontmatter.harnesses).toEqual(["codex", "claude", "pi"]);
		expect(grown.report.merged).toHaveLength(1);
	});

	it("keeps the first of two existing rules with the same normalized body", async () => {
		const a = await write("a.md", TDD);
		const [one] = (await imp([{ harness: "claude", path: a }])).fragments;
		if (one === undefined) throw new Error("no fragment");
		const twin = structuredClone(one);
		twin.frontmatter.id = "zz-twin";
		const policy = { rules: [one, twin] };
		const b = await write("b.md", TDD);
		const next = await importRules([{ harness: "pi", path: b }], policy as Policy, { now: NOW });
		expect(next.fragments[0]?.frontmatter.harnesses).toEqual(["claude", "pi"]);
		expect(next.fragments[1]?.frontmatter.harnesses).toEqual(["claude"]);
	});
});

describe("importRules: normalization inside code fences", () => {
	it("treats fenced blank lines and trailing spaces as significant", async () => {
		const a = await write("a.md", "## Code\n```\nx\n\n\n\ny\n```\n");
		const b = await write("b.md", "## Code\n```\nx\n\ny\n```\n");
		const c = await write("c.md", "## Code\n```\nx  \n\n\n\ny\n```\n");
		const { fragments } = await imp([
			{ harness: "claude", path: a },
			{ harness: "codex", path: b },
			{ harness: "pi", path: c },
		]);
		expect(fragments).toHaveLength(3);
		expect(normalizeText("a  \n\n\n\nb\n```\nc  \n\n\n\nd\n```")).toBe(
			"a\n\nb\n```\nc  \n\n\n\nd\n```",
		);
	});

	it("does not reverse {{HOME}} substitution in rendered text", async () => {
		const a = await write("a.md", "## Paths\nSee {{HOME}}/x\n");
		const b = await write("b.md", `## Paths\nSee ${fx.home}/x\n`);
		const { fragments } = await imp([
			{ harness: "claude", path: a },
			{ harness: "codex", path: b },
		]);
		expect(fragments).toHaveLength(2);
	});
});
