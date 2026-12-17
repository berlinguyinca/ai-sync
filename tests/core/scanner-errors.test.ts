import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeEnvironment } from "../../src/core/environment.js";
import { SyncError as LeafSyncError } from "../../src/core/errors.js";
import { scanDirectory } from "../../src/core/scanner.js";
import { SyncError, syncPush } from "../../src/core/sync-engine.js";
import { gitClient } from "../../src/git/client.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

class FixtureClaudeEnv extends ClaudeEnvironment {
	constructor(private readonly dir: string) {
		super();
	}
	override getConfigDir(): string {
		return this.dir;
	}
}

const posixUser = process.platform !== "win32" && process.getuid?.() !== 0;
const SECRET = "TOP-SECRET-FILE-CONTENT";

async function write(file: string, content = "x\n"): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
	return p.then(
		() => undefined,
		(e: unknown) => e,
	);
}

describe("scanDirectory fails closed", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-scan-errors-"));
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("re-exports the leaf SyncError from sync-engine", () => {
		expect(SyncError).toBe(LeafSyncError);
	});

	it.skipIf(!posixUser)("throws SyncError for an unreadable subdirectory", async () => {
		await write(path.join(dir, "commands", "locked", "a.md"), SECRET);
		await write(path.join(dir, "commands", "b.md"));
		const locked = path.join(dir, "commands", "locked");
		await fs.chmod(locked, 0o000);
		try {
			const err = await rejection(scanDirectory(dir));
			expect(err).toBeInstanceOf(SyncError);
			const msg = (err as SyncError).message;
			expect(msg).toContain("locked");
			expect(msg).toContain("EACCES");
			expect(msg).not.toContain(SECRET);
		} finally {
			await fs.chmod(locked, 0o755);
		}
	});

	it.skipIf(!posixUser)("throws SyncError for an unreadable symlinked directory", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-scan-out-"));
		try {
			await write(path.join(outside, "a.md"), SECRET);
			await fs.mkdir(path.join(dir, "commands"));
			await fs.symlink(outside, path.join(dir, "commands", "gw"));
			await fs.chmod(outside, 0o000);
			try {
				const err = await rejection(scanDirectory(dir));
				expect(err).toBeInstanceOf(SyncError);
				expect((err as SyncError).message).not.toContain(SECRET);
			} finally {
				await fs.chmod(outside, 0o755);
			}
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	it.skipIf(!posixUser)("throws SyncError when a symlink target cannot be stat'ed", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-scan-out-"));
		try {
			await write(path.join(outside, "a.md"));
			await fs.mkdir(path.join(dir, "commands"));
			await fs.symlink(path.join(outside, "a.md"), path.join(dir, "commands", "a.md"));
			await fs.chmod(outside, 0o000);
			try {
				const err = await rejection(scanDirectory(dir));
				expect(err).toBeInstanceOf(SyncError);
				expect((err as SyncError).message).toContain("EACCES");
			} finally {
				await fs.chmod(outside, 0o755);
			}
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	it("skips a broken symlink (ENOENT)", async () => {
		await write(path.join(dir, "commands", "b.md"));
		await fs.symlink(path.join(dir, "nowhere"), path.join(dir, "commands", "dead.md"));
		expect(await scanDirectory(dir)).toEqual(["commands/b.md"]);
	});

	it("skips a symlink loop (ELOOP)", async () => {
		await write(path.join(dir, "commands", "b.md"));
		await fs.symlink(path.join(dir, "commands", "l2"), path.join(dir, "commands", "l1"));
		await fs.symlink(path.join(dir, "commands", "l1"), path.join(dir, "commands", "l2"));
		expect(await scanDirectory(dir)).toEqual(["commands/b.md"]);
	});
});

describe("syncPush with an unreadable subdirectory", () => {
	let fx: SyncFixture;
	let claudeDir: string;
	let stateRoot: string;
	let prevState: string | undefined;

	beforeEach(async () => {
		fx = await createSyncFixture({ envs: ["claude"] });
		claudeDir = path.join(fx.home, ".claude");
		stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-scan-errors-state-"));
		prevState = process.env.XDG_STATE_HOME;
		process.env.XDG_STATE_HOME = stateRoot;
		await write(path.join(fx.repoDir, ".sync-version"), "2\n");
		const git = gitClient(fx.repoDir);
		await git.add(".sync-version");
		await git.commit("v2");
		await git.push("origin", "main");
	});
	afterEach(async () => {
		if (prevState === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = prevState;
		await fs.rm(stateRoot, { recursive: true, force: true });
		await fx.cleanup();
	});

	it.skipIf(!posixUser)("rejects with SyncError and keeps repo copies", async () => {
		const repoCopy = path.join(fx.repoDir, "claude", "commands", "locked", "a.md");
		await write(repoCopy, "repo copy\n");
		const git = gitClient(fx.repoDir);
		await git.add("claude/commands/locked/a.md");
		await git.commit("seed");
		await write(path.join(claudeDir, "commands", "locked", "a.md"), "repo copy\n");
		await write(path.join(claudeDir, "CLAUDE.md"), "changed\n");
		const locked = path.join(claudeDir, "commands", "locked");
		await fs.chmod(locked, 0o000);
		try {
			const err = await rejection(
				syncPush({
					syncRepoDir: fx.repoDir,
					environments: [new FixtureClaudeEnv(claudeDir)],
					homeDir: fx.home,
					skipDiscovery: true,
					noProvision: true,
				}),
			);
			expect(err).toBeInstanceOf(SyncError);
			expect(await fs.readFile(repoCopy, "utf8")).toBe("repo copy\n");
		} finally {
			await fs.chmod(locked, 0o755);
		}
	});
});

describe("classifyDrift", () => {
	it.skipIf(!posixUser)("propagates SyncError for an unreadable config subdir", async () => {
		const fx = await createSyncFixture({ envs: ["claude"] });
		const claudeDir = path.join(fx.home, ".claude");
		const locked = path.join(claudeDir, "commands", "locked");
		try {
			await write(path.join(locked, "a.md"));
			await fs.chmod(locked, 0o000);
			try {
				const { classifyDrift } = await import("../../src/core/drift.js");
				const err = await rejection(
					classifyDrift([new FixtureClaudeEnv(claudeDir)], fx.repoDir, fx.home),
				);
				expect(err).toBeInstanceOf(SyncError);
			} finally {
				await fs.chmod(locked, 0o755);
			}
		} finally {
			await fx.cleanup();
		}
	});
});
