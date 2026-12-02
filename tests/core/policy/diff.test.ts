import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type DiffItem,
	diffExitCode,
	diffPolicy,
	type PolicyDiffReport,
} from "../../../src/core/policy/diff.js";
import type { RenderedFile } from "../../../src/core/policy/render-rules.js";
import type { Unsupported } from "../../../src/core/policy/schema.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

let fx: SyncFixture;

beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["claude", "codex"] });
});
afterEach(async () => {
	await fx.cleanup();
});

const block = (id: string, body: string) =>
	`<!-- ai-sync:rule ${id} -->\n${body}\n<!-- /ai-sync:rule -->`;

const claudeFile = (content: string): RenderedFile => ({
	harness: "claude",
	relPath: "CLAUDE.md",
	content,
});

async function writeClaude(content: string): Promise<void> {
	await fs.writeFile(path.join(fx.home, ".claude", "CLAUDE.md"), content);
}

const report = (...statuses: DiffItem["status"][]): PolicyDiffReport => ({
	items: statuses.map((status) => ({ harness: "claude", path: "x", status })),
});

describe("diffExitCode", () => {
	it("is 0 for only unsupported, in-sync and skipped items", () => {
		expect(diffExitCode(report("unsupported", "in-sync", "skipped"))).toBe(0);
		expect(diffExitCode({ items: [] })).toBe(0);
	});
	it("is 1 for differs or missing", () => {
		expect(diffExitCode(report("in-sync", "differs"))).toBe(1);
		expect(diffExitCode(report("missing"))).toBe(1);
	});
});

describe("diffPolicy", () => {
	it("reports in-sync when rendered fragments match, ignoring foreign content", async () => {
		const content = `${block("a", "alpha")}\n`;
		await writeClaude(`# mine\n\n${content}\ntrailing user text\n`);
		const r = await diffPolicy([claudeFile(content)], [], fx.home);
		expect(r.items).toEqual([{ harness: "claude", path: "CLAUDE.md", status: "in-sync" }]);
	});

	it("reports missing when the file is absent but the config dir exists", async () => {
		const r = await diffPolicy([claudeFile(`${block("a", "alpha")}\n`)], [], fx.home);
		expect(r.items[0]).toMatchObject({ status: "missing", ids: ["a"] });
		expect(diffExitCode(r)).toBe(1);
	});

	it("reports differs with changed fragment ids only", async () => {
		await writeClaude(`${block("a", "alpha")}\n\n${block("b", "old")}\n`);
		const next = `${block("a", "alpha")}\n\n${block("b", "new")}\n\n${block("c", "gamma")}\n`;
		const r = await diffPolicy([claudeFile(next)], [], fx.home);
		expect(r.items[0]).toMatchObject({ status: "differs", ids: ["b", "c"] });
	});

	it("reports stale on-disk fragments no longer rendered as differs", async () => {
		await writeClaude(`${block("a", "alpha")}\n\n${block("gone", "x")}\n`);
		const r = await diffPolicy([claudeFile(`${block("a", "alpha")}\n`)], [], fx.home);
		expect(r.items[0]).toMatchObject({ status: "differs", ids: ["gone"] });
	});

	it("skips a harness whose config dir is absent", async () => {
		const file: RenderedFile = { harness: "pi", relPath: "AGENTS.md", content: "x\n" };
		const r = await diffPolicy([file], [], fx.home);
		expect(r.items[0]).toMatchObject({ harness: "pi", status: "skipped" });
		expect(diffExitCode(r)).toBe(0);
	});

	it("passes unsupported items through and exits 0", async () => {
		const u: Unsupported = { harness: "codex", id: "hook-1", reason: "no hooks" };
		const r = await diffPolicy([], [u], fx.home);
		expect(r.items).toEqual([
			{ harness: "codex", path: "hook-1", status: "unsupported", reason: "no hooks" },
		]);
		expect(diffExitCode(r)).toBe(0);
	});

	it("never puts file content in the report", async () => {
		const secret = "PLANTED-SECRET-MARKER-9f3";
		await writeClaude(`${block("a", `old ${secret}`)}\n`);
		const r = await diffPolicy([claudeFile(`${block("a", `new ${secret}`)}\n`)], [], fx.home);
		expect(r.items[0]?.status).toBe("differs");
		expect(JSON.stringify(r)).not.toContain(secret);
	});

	it("compares whole content when no fragments are present", async () => {
		const file: RenderedFile = { harness: "claude", relPath: "plain.txt", content: "a\n" };
		await fs.writeFile(path.join(fx.home, ".claude", "plain.txt"), "b\n");
		const r = await diffPolicy([file], [], fx.home);
		expect(r.items[0]).toMatchObject({ status: "differs" });
		await fs.writeFile(path.join(fx.home, ".claude", "plain.txt"), "a\n");
		expect((await diffPolicy([file], [], fx.home)).items[0]?.status).toBe("in-sync");
	});
});
