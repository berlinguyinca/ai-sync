import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type DiffItem,
	diffExitCode,
	diffPolicy,
	type HarnessDirs,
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

/** Explicit dirs under the fixture home (fixture home is not the process HOME). */
const dirsOf = (home: string): HarnessDirs => ({
	claude: path.join(home, ".claude"),
	codex: path.join(home, ".codex"),
	opencode: path.join(home, ".config", "opencode"),
	pi: path.join(home, ".pi", "agent"),
});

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
		const r = await diffPolicy([claudeFile(content)], [], dirsOf(fx.home));
		expect(r.items).toEqual([{ harness: "claude", path: "CLAUDE.md", status: "in-sync" }]);
	});

	it("reports missing when the file is absent but the config dir exists", async () => {
		const r = await diffPolicy([claudeFile(`${block("a", "alpha")}\n`)], [], dirsOf(fx.home));
		expect(r.items[0]).toMatchObject({ status: "missing", ids: ["a"] });
		expect(diffExitCode(r)).toBe(1);
	});

	it("reports differs with changed fragment ids only", async () => {
		await writeClaude(`${block("a", "alpha")}\n\n${block("b", "old")}\n`);
		const next = `${block("a", "alpha")}\n\n${block("b", "new")}\n\n${block("c", "gamma")}\n`;
		const r = await diffPolicy([claudeFile(next)], [], dirsOf(fx.home));
		expect(r.items[0]).toMatchObject({ status: "differs", ids: ["b", "c"] });
	});

	it("reports stale on-disk fragments no longer rendered as differs", async () => {
		await writeClaude(`${block("a", "alpha")}\n\n${block("gone", "x")}\n`);
		const r = await diffPolicy([claudeFile(`${block("a", "alpha")}\n`)], [], dirsOf(fx.home));
		expect(r.items[0]).toMatchObject({ status: "differs", ids: ["gone"] });
	});

	it("skips a harness whose config dir is absent", async () => {
		const file: RenderedFile = { harness: "pi", relPath: "AGENTS.md", content: "x\n" };
		const r = await diffPolicy([file], [], dirsOf(fx.home));
		expect(r.items[0]).toMatchObject({ harness: "pi", status: "skipped" });
		expect(diffExitCode(r)).toBe(0);
	});

	it("passes unsupported items through and exits 0", async () => {
		const u: Unsupported = { harness: "codex", id: "hook-1", reason: "no hooks" };
		const r = await diffPolicy([], [u], dirsOf(fx.home));
		expect(r.items).toEqual([
			{ harness: "codex", path: "hook-1", status: "unsupported", reason: "no hooks" },
		]);
		expect(diffExitCode(r)).toBe(0);
	});

	it("never puts file content in the report", async () => {
		const secret = "PLANTED-SECRET-MARKER-9f3";
		await writeClaude(`${block("a", `old ${secret}`)}\n`);
		const r = await diffPolicy(
			[claudeFile(`${block("a", `new ${secret}`)}\n`)],
			[],
			dirsOf(fx.home),
		);
		expect(r.items[0]?.status).toBe("differs");
		expect(JSON.stringify(r)).not.toContain(secret);
	});

	it("compares whole content when no fragments are present", async () => {
		const file: RenderedFile = { harness: "claude", relPath: "plain.txt", content: "a\n" };
		await fs.writeFile(path.join(fx.home, ".claude", "plain.txt"), "b\n");
		const r = await diffPolicy([file], [], dirsOf(fx.home));
		expect(r.items[0]).toMatchObject({ status: "differs" });
		await fs.writeFile(path.join(fx.home, ".claude", "plain.txt"), "a\n");
		expect((await diffPolicy([file], [], dirsOf(fx.home))).items[0]?.status).toBe("in-sync");
	});
});

const ENV_KEYS = ["CODEX_HOME", "PI_CODING_AGENT_DIR", "XDG_CONFIG_HOME"] as const;

describe("diffPolicy default dirs honor env overrides", () => {
	const saved: Record<string, string | undefined> = {};
	let tmp: string;
	beforeEach(async () => {
		for (const k of ENV_KEYS) saved[k] = process.env[k];
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), "policy-diff-env-"));
	});
	afterEach(async () => {
		for (const k of ENV_KEYS) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
		await fs.rm(tmp, { recursive: true, force: true });
	});

	it("compares in CODEX_HOME, PI_CODING_AGENT_DIR and XDG_CONFIG_HOME dirs", async () => {
		const codex = path.join(tmp, "codex");
		const pi = path.join(tmp, "pi");
		const xdg = path.join(tmp, "xdg");
		await fs.mkdir(codex);
		await fs.mkdir(pi);
		await fs.mkdir(path.join(xdg, "opencode"), { recursive: true });
		process.env.CODEX_HOME = codex;
		process.env.PI_CODING_AGENT_DIR = pi;
		process.env.XDG_CONFIG_HOME = xdg;
		const content = `${block("a", "alpha")}\n`;
		await fs.writeFile(path.join(codex, "AGENTS.md"), content);
		await fs.writeFile(path.join(pi, "AGENTS.md"), `${block("a", "stale")}\n`);
		const mk = (harness: RenderedFile["harness"]): RenderedFile => ({
			harness,
			relPath: "AGENTS.md",
			content,
		});
		const r = await diffPolicy([mk("codex"), mk("pi"), mk("opencode")], []);
		expect(r.items.map((i) => i.status)).toEqual(["in-sync", "differs", "missing"]);
	});
});

describe("diffPolicy edge cases", () => {
	it("treats an empty render against a marker-less user file as in-sync", async () => {
		await writeClaude("only my own notes\n");
		const r = await diffPolicy([claudeFile("")], [], dirsOf(fx.home));
		expect(r.items[0]).toMatchObject({ status: "in-sync" });
	});

	it("parses CRLF files", async () => {
		const content = `${block("a", "alpha")}\n`;
		await writeClaude(content.replaceAll("\n", "\r\n"));
		const r = await diffPolicy([claudeFile(content)], [], dirsOf(fx.home));
		expect(r.items[0]).toMatchObject({ status: "in-sync" });
	});

	it("reports an unreadable target per item instead of rejecting", async () => {
		const content = `${block("a", "alpha")}\n`;
		await fs.mkdir(path.join(fx.home, ".claude", "CLAUDE.md"));
		const other: RenderedFile = { harness: "claude", relPath: "OTHER.md", content: "" };
		const r = await diffPolicy([claudeFile(content), other], [], dirsOf(fx.home));
		expect(r.items[0]).toMatchObject({ status: "differs", reason: "unreadable: EISDIR" });
		expect(r.items[1]?.status).toBe("in-sync");
		expect(diffExitCode(r)).toBe(1);
	});

	it.skipIf(process.getuid?.() === 0)("reports a permission-denied config dir", async () => {
		const locked = path.join(fx.home, "locked");
		await fs.mkdir(path.join(locked, "cfg"), { recursive: true });
		await fs.chmod(locked, 0o000);
		try {
			const dirs = { ...dirsOf(fx.home), claude: path.join(locked, "cfg") };
			const r = await diffPolicy([claudeFile(`${block("a", "x")}\n`)], [], dirs);
			expect(r.items[0]).toMatchObject({ status: "differs", reason: "unreadable: EACCES" });
		} finally {
			await fs.chmod(locked, 0o700);
		}
	});
});
