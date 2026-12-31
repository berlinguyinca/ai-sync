import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { handlePolicyApply } from "../../../src/cli/commands/policy.js";
import { getStateDir } from "../../../src/platform/paths.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const claudeFile = () => path.join(os.homedir(), ".claude", "CLAUDE.md");
const codexFile = () => path.join(os.homedir(), ".codex", "AGENTS.md");
const read = (f: string) => fs.readFile(f, "utf8");
const BLOCK =
	"<!-- BEGIN acme -->\nUse acme for deploys.\n\nNever skip acme checks.\n<!-- END acme -->\n";
let fx: SyncFixture;
let savedInstall: string | undefined;
let installDir: string;

const rulesDir = () => path.join(fx.repoDir, "policy", "rules");
const ingested = async () =>
	(await fs.readdir(rulesDir())).filter((n) => n.startsWith("80-ingested-"));
const apply = () => handlePolicyApply({ repoDir: fx.repoDir });
const append = async (file: string, text: string) => fs.appendFile(file, `\n${text}`);
async function tombstones(): Promise<{ id: string }[]> {
	const raw = await read(path.join(fx.repoDir, "policy", "tombstones.yaml"));
	return (parseYaml(raw) as { tombstones: { id: string }[] }).tombstones;
}
async function writeRule(id: string, body: string, harnesses = "[all]"): Promise<void> {
	await fs.mkdir(rulesDir(), { recursive: true });
	const fm = `id: ${id}\nharnesses: ${harnesses}\nprovenance:\n  source: import:claude\n  addedAt: 2026-01-01T00:00:00Z\n`;
	await fs.writeFile(path.join(rulesDir(), `${id}.md`), `---\n${fm}---\n${body}\n`);
}

beforeEach(async () => {
	fx = await createSyncFixture();
	installDir = await fs.mkdtemp(path.join(os.tmpdir(), "ingest-"));
	savedInstall = process.env.AI_SYNC_INSTALL_DIR;
	process.env.AI_SYNC_INSTALL_DIR = installDir;
	await fs.writeFile(path.join(installDir, ".environments.json"), '["claude","codex"]');
	await fs.mkdir(path.join(os.homedir(), ".claude"), { recursive: true });
	await fs.mkdir(path.join(os.homedir(), ".codex"), { recursive: true });
	await writeRule("style", "Be terse.");
	await apply();
});

afterEach(async () => {
	if (savedInstall === undefined) delete process.env.AI_SYNC_INSTALL_DIR;
	else process.env.AI_SYNC_INSTALL_DIR = savedInstall;
	await fs.rm(installDir, { recursive: true, force: true });
	await fs.rm(path.join(getStateDir(), "policy-ledger.json"), { force: true });
	await fs.rm(path.join(os.homedir(), ".claude"), { recursive: true, force: true });
	await fs.rm(path.join(os.homedir(), ".codex"), { recursive: true, force: true });
	await fx.cleanup();
});

describe("ingest of foreign text", () => {
	it("absorbs a hand-added paragraph once, tagged with provenance, and renders it", async () => {
		await append(codexFile(), "My own note about tabs.\n");
		const out = await apply();
		expect(out.kind).toBe("applied");
		const files = await ingested();
		expect(files).toHaveLength(1);
		const text = await read(path.join(rulesDir(), files[0] as string));
		expect(text).toContain("harnesses:\n  - codex");
		expect(text).toContain(`source: ingest:codex:${os.hostname()}`);
		expect(text).toContain("My own note about tabs.");
		expect(await read(codexFile())).toContain("<!-- ai-sync:rule block-");
		expect(await read(claudeFile())).not.toContain("tabs");
		const again = await apply();
		expect(again).toEqual({ kind: "applied", changed: [], skipped: [] });
		expect(await ingested()).toHaveLength(1);
	});

	it("recognises a re-appended installer block, across harnesses and updates", async () => {
		await append(codexFile(), BLOCK);
		await apply();
		await append(codexFile(), BLOCK);
		await append(claudeFile(), BLOCK);
		await apply();
		const files = await ingested();
		expect(files).toEqual(["80-ingested-acme.md"]);
		const frontmatter = (await read(path.join(rulesDir(), files[0] as string))).split("---")[1];
		expect((parseYaml(frontmatter as string) as { harnesses: string[] }).harnesses).toEqual([
			"codex",
			"claude",
		]);
		await fs.writeFile(codexFile(), (await read(codexFile())).replaceAll("deploys", "releases"));
		await apply();
		expect(await ingested()).toEqual(files);
		expect(await read(path.join(rulesDir(), files[0] as string))).toContain("releases");
		expect(await read(path.join(rulesDir(), files[0] as string))).not.toContain("BEGIN");
	});

	it("edits inside a rendered block update the fragment and reach every harness", async () => {
		await fs.writeFile(codexFile(), (await read(codexFile())).replace("terse", "very terse"));
		const out = await apply();
		expect(out).toMatchObject({ kind: "applied", ingested: { updated: ["style"] } });
		expect(await read(path.join(rulesDir(), "style.md"))).toContain("Be very terse.");
		expect(await read(claudeFile())).toContain("Be very terse.");
	});

	it("deleting a rendered block tombstones it and drops the fragment; a re-append stays ignored", async () => {
		await append(codexFile(), BLOCK);
		await apply();
		const stripped = (await read(codexFile())).replace(
			/<!-- ai-sync:rule acme -->[\s\S]*?<!-- \/ai-sync:rule -->\n?/,
			"",
		);
		await fs.writeFile(codexFile(), stripped);
		await fs.writeFile(
			claudeFile(),
			(await read(claudeFile())).replace(
				/<!-- ai-sync:rule acme -->[\s\S]*?<!-- \/ai-sync:rule -->\n?/,
				"",
			),
		);
		await expect(apply()).resolves.toMatchObject({ ingested: { tombstoned: ["acme"] } });
		expect((await tombstones()).map((t) => t.id)).toEqual(["acme"]);
		expect(await ingested()).toEqual([]);
		await append(codexFile(), BLOCK);
		await expect(apply()).resolves.toMatchObject({ kind: "applied" });
		expect(await ingested()).toEqual([]);
		expect(await tombstones()).toHaveLength(1);
	});

	it("absorbs an unknown marker block and refuses text that cannot render", async () => {
		await fs.appendFile(
			codexFile(),
			"\n<!-- ai-sync:rule gone -->\nOld rule text.\n<!-- /ai-sync:rule -->\n",
		);
		await apply();
		expect(await ingested()).toEqual(["80-ingested-gone.md"]);
		await append(codexFile(), "Template {{NOPE}} stays literal.\n");
		const before = await read(codexFile());
		const out = await apply();
		expect(out.kind).toBe("foreign");
		expect(await read(codexFile())).toBe(before);
		expect(await ingested()).toEqual(["80-ingested-gone.md"]);
	});
});

describe("ingest fails closed", () => {
	it("refuses when a block was edited on disk and in the policy", async () => {
		await fs.writeFile(codexFile(), (await read(codexFile())).replace("terse", "curt"));
		await writeRule("style", "Be brief.");
		const disk = await read(codexFile());
		const out = await apply();
		expect(out.kind).toBe("foreign");
		expect(await read(codexFile())).toBe(disk);
		expect(await read(path.join(rulesDir(), "style.md"))).toContain("Be brief.");
	});

	it("takes a pulled policy change over an untouched block", async () => {
		await writeRule("style", "Be brief.");
		await expect(apply()).resolves.toMatchObject({ kind: "applied" });
		expect(await read(codexFile())).toContain("Be brief.");
	});

	it("never treats a file that lost every managed block as deletions", async () => {
		await fs.writeFile(codexFile(), "Replaced by another tool.\n");
		const out = await apply();
		expect(out.kind).toBe("foreign");
		await expect(fs.stat(path.join(rulesDir(), "style.md"))).resolves.toBeDefined();
	});

	it("re-renders a differing block when no apply record exists, keeping a backup", async () => {
		await fs.rm(path.join(getStateDir(), "policy-ledger.json"), { force: true });
		await fs.writeFile(codexFile(), (await read(codexFile())).replace("terse", "curt"));
		const out = await apply();
		expect(out.kind).toBe("applied");
		expect(await read(codexFile())).toContain("Be terse.");
		expect(await read(path.join(rulesDir(), "style.md"))).toContain("Be terse.");
	});

	it("refuses an unclosed installer block and two harnesses editing one rule differently", async () => {
		await append(codexFile(), "<!-- BEGIN acme -->\nNever closed.\n");
		expect((await apply()).kind).toBe("foreign");
		await fs.writeFile(codexFile(), (await read(codexFile())).replace(/\n<!-- BEGIN[\s\S]*/, ""));
		await fs.writeFile(codexFile(), (await read(codexFile())).replace("terse", "curt"));
		await fs.writeFile(claudeFile(), (await read(claudeFile())).replace("terse", "brief"));
		expect((await apply()).kind).toBe("foreign");
		expect(await read(path.join(rulesDir(), "style.md"))).toContain("Be terse.");
	});

	it("refuses to rewrite a rule that uses variables from its rendered text", async () => {
		await writeRule("where", "Home is {{HOME}}.");
		await apply();
		await fs.writeFile(codexFile(), (await read(codexFile())).replace("Home is", "House is"));
		expect((await apply()).kind).toBe("foreign");
	});

	it("keeps a fenced block with blank lines whole, and a heading with its paragraph", async () => {
		await append(codexFile(), "```sh\nrun one\n\nrun two\n```\n\n## Notes\n\nKeep notes short.\n");
		await apply();
		const bodies = await Promise.all((await ingested()).map((n) => read(path.join(rulesDir(), n))));
		expect(bodies).toHaveLength(2);
		expect(bodies.some((b) => b.includes("run one\n\nrun two\n```"))).toBe(true);
		expect(bodies.some((b) => b.includes("## Notes\n\nKeep notes short."))).toBe(true);
	});

	it("an emptied block is a deletion, and a tombstoned stray marker block is left alone", async () => {
		await fs.writeFile(codexFile(), (await read(codexFile())).replace("Be terse.", ""));
		const first = await apply();
		expect(first).toMatchObject({ ingested: { tombstoned: ["style"] } });
		const stray = "<!-- ai-sync:rule style -->\nBe terse.\n<!-- /ai-sync:rule -->\n";
		await append(codexFile(), stray);
		await expect(apply()).resolves.toMatchObject({ kind: "applied" });
		expect(await ingested()).toEqual([]);
		expect(await read(codexFile())).toContain("Be terse.");
	});
});
