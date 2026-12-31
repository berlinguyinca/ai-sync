import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeAllowlistFn, makeDefaultAllowlistFn } from "../../src/core/env-helpers.js";
import { ClaudeEnvironment } from "../../src/core/environment.js";
import { type AllowlistFn, scanDirectory } from "../../src/core/scanner.js";

let root: string;
const isRoot = process.getuid?.() === 0;

async function write(rel: string): Promise<void> {
	await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
	await fs.writeFile(path.join(root, rel), "x\n");
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "scanner-prune-"));
});
afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

describe("scanDirectory only enters directories that can hold synced files", () => {
	const lists: [string, AllowlistFn][] = [
		["env", makeAllowlistFn(new ClaudeEnvironment(), { exclude: ["skills/big*", "drafts"] })],
		["v1", makeDefaultAllowlistFn({ exclude: ["skills/big*", "drafts"] })],
	];

	it.skipIf(isRoot).each(lists)(
		"%s: never opens folders outside the allowlist or excluded",
		async (_n, allow) => {
			await write("skills/a/SKILL.md");
			await write("plugins/cache/p/x.md");
			// Unreadable directories prove they are not opened: reading one throws.
			const closed = [
				"sessions/2026",
				"skills/big-one",
				"skills/a/drafts",
				"skills/a/node_modules",
			];
			for (const dir of closed) await fs.mkdir(path.join(root, dir), { recursive: true });
			for (const dir of closed) await fs.chmod(path.join(root, dir), 0o000);
			await fs.chmod(path.join(root, "sessions"), 0o000);
			try {
				expect(await scanDirectory(root, allow)).toEqual([
					"plugins/cache/p/x.md",
					"skills/a/SKILL.md",
				]);
			} finally {
				await fs.chmod(path.join(root, "sessions"), 0o755);
				for (const dir of closed) await fs.chmod(path.join(root, dir), 0o755);
			}
		},
	);

	it.each(lists)("%s: finds the same files as an unpruned scan", async (_n, allow) => {
		for (const f of [
			"settings.json",
			"skills/a/SKILL.md",
			"skills/a/x",
			"skills/bigger.md",
			"skills/big-one/SKILL.md",
			"skills/deep/er/still/f.md",
			"plugins/install-counts-cache.json",
			"plugins/other/x.md",
			"plugins/data/x/y.json",
			"agents/logs/x.md",
			"projects/skills/a.md",
		])
			await write(f);
		await fs.symlink(path.join(root, "projects/skills"), path.join(root, "agents/linked"));
		const plain = Object.assign((p: string) => allow(p), {
			isIgnored: allow.isIgnored,
			followExternalSymlinks: allow.followExternalSymlinks,
		});
		const pruned = await scanDirectory(root, allow);
		expect(pruned).toEqual(await scanDirectory(root, plain));
		expect(pruned).toContain("agents/linked/a.md");
		expect(pruned).toContain("skills/deep/er/still/f.md");
	});
});
