import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handlePush } from "../../src/cli/commands/push.js";
import { ClaudeEnvironment } from "../../src/core/environment.js";
import { readLocalFile, SyncError, syncPush } from "../../src/core/sync-engine.js";
import { gitClient } from "../../src/git/client.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

/** Claude environment rooted in the fixture HOME instead of the process HOME. */
class FixtureClaudeEnv extends ClaudeEnvironment {
	constructor(private readonly dir: string) {
		super();
	}
	override getConfigDir(): string {
		return this.dir;
	}
}

const isRoot = process.getuid?.() === 0;
const SECRET = "TOP-SECRET-FILE-CONTENT";

let fx: SyncFixture;
let claudeDir: string;
let env: ClaudeEnvironment;
let prevState: string | undefined;
let stateRoot: string;
let prevExitCode: typeof process.exitCode;

async function write(file: string, content = "x\n"): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
}

function opts(extra: { dryRun?: boolean } = {}) {
	return {
		syncRepoDir: fx.repoDir,
		environments: [env],
		homeDir: fx.home,
		skipDiscovery: true,
		noProvision: true,
		...extra,
	};
}

async function setVersion2(): Promise<void> {
	await write(path.join(fx.repoDir, ".sync-version"), "2\n");
	const git = gitClient(fx.repoDir);
	await git.add(".sync-version");
	await git.commit("v2");
	await git.push("origin", "main");
}

beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["claude"] });
	claudeDir = path.join(fx.home, ".claude");
	env = new FixtureClaudeEnv(claudeDir);
	stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-push-errors-state-"));
	prevState = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = stateRoot;
	prevExitCode = process.exitCode;
	await setVersion2();
});

afterEach(async () => {
	process.exitCode = prevExitCode;
	if (prevState === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = prevState;
	await fs.rm(stateRoot, { recursive: true, force: true });
	await fx.cleanup();
});

describe("syncPush error handling", () => {
	it.skipIf(isRoot)(
		"rejects with SyncError naming the path when a config file is unreadable",
		async () => {
			const bad = path.join(claudeDir, "CLAUDE.md");
			await write(bad, SECRET);
			await write(path.join(claudeDir, "settings.json"), "{}\n");
			await fs.chmod(bad, 0o000);
			try {
				const err = await syncPush(opts()).then(
					() => undefined,
					(e: unknown) => e,
				);
				expect(err).toBeInstanceOf(SyncError);
				const syncErr = err as SyncError;
				expect(syncErr.name).toBe("SyncError");
				expect(syncErr.message).toContain("CLAUDE.md");
				expect(syncErr.message).not.toContain(SECRET);
				expect(syncErr.cause).toBeInstanceOf(Error);
			} finally {
				await fs.chmod(bad, 0o644);
			}
		},
	);

	it.skipIf(isRoot)(
		"rejects with SyncError when the config dir exists but is inaccessible",
		async () => {
			await write(path.join(claudeDir, "CLAUDE.md"), "hello\n");
			await fs.chmod(fx.home, 0o000);
			try {
				const err = await syncPush(opts()).then(
					() => undefined,
					(e: unknown) => e,
				);
				expect(err).toBeInstanceOf(SyncError);
				expect((err as SyncError).message).toContain(".claude");
			} finally {
				await fs.chmod(fx.home, 0o755);
			}
		},
	);

	it.skipIf(isRoot)("rejects with SyncError when shared/ is inaccessible", async () => {
		const shared = path.join(fx.repoDir, "shared");
		await write(path.join(shared, "frag.md"), SECRET);
		await write(path.join(claudeDir, "CLAUDE.md"), "hello\n"); // dirty repo so push reaches staging
		await fs.chmod(shared, 0o000);
		try {
			const err = await syncPush(opts()).then(
				() => undefined,
				(e: unknown) => e,
			);
			expect(err).toBeInstanceOf(SyncError);
			expect((err as SyncError).message).toContain("shared");
			expect((err as SyncError).message).not.toContain(SECRET);
		} finally {
			await fs.chmod(shared, 0o755);
		}
	});

	it("pushes normally when the config dir is absent (ENOENT)", async () => {
		await fs.rm(claudeDir, { recursive: true, force: true });
		const result = await syncPush(opts());
		expect(result.errors).toBeUndefined();
		expect(result.pushed).toBe(false);
	});

	it("dry run tolerates a repo subdir that does not exist yet", async () => {
		await write(path.join(claudeDir, "CLAUDE.md"), "hello\n");
		const result = await syncPush(opts({ dryRun: true }));
		expect(result.errors).toBeUndefined();
		expect(result.fileChanges.map((c) => c.path)).toContain("claude/CLAUDE.md");
	});

	it("pushes a readable config file", async () => {
		await write(path.join(claudeDir, "CLAUDE.md"), "hello\n");
		const result = await syncPush(opts());
		expect(result.pushed).toBe(true);
		expect(result.errors).toBeUndefined();
	});
});

describe("handlePush exit code", () => {
	it.skipIf(isRoot)("sets process.exitCode = 1 when the push result has errors", async () => {
		// handlePush reads environments from the (hermetic) process HOME.
		const home = os.homedir();
		await write(path.join(home, ".claude", "CLAUDE.md"), "hello\n");
		const first = await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
		expect(first.errors).toBeUndefined();
		expect(process.exitCode).not.toBe(1);

		// Stale repo file that push must prune, in a read-only dir: rm fails (EACCES).
		const repoEnvDir = path.join(fx.repoDir, "claude");
		await write(path.join(repoEnvDir, "commands", "stale.md"));
		const locked = path.join(repoEnvDir, "commands");
		await fs.chmod(locked, 0o555);
		try {
			const result = await handlePush({ repoPath: fx.repoDir, skipDiscovery: true });
			expect(result.errors).toBeDefined();
			expect(process.exitCode).toBe(1);
		} finally {
			await fs.chmod(locked, 0o755);
			await fs.rm(path.join(home, ".claude"), { recursive: true, force: true });
		}
	});
});

describe("readLocalFile", () => {
	it("returns null when the file vanished (ENOENT)", async () => {
		expect(await readLocalFile(path.join(fx.home, "gone.md"))).toBeNull();
	});

	it("returns the content of a readable file", async () => {
		const f = path.join(fx.home, "a.md");
		await write(f, "abc\n");
		expect(await readLocalFile(f)).toBe("abc\n");
	});

	it.skipIf(isRoot)("throws SyncError for non-ENOENT failures", async () => {
		const f = path.join(fx.home, "b.md");
		await write(f, SECRET);
		await fs.chmod(f, 0o000);
		try {
			await expect(readLocalFile(f)).rejects.toBeInstanceOf(SyncError);
		} finally {
			await fs.chmod(f, 0o644);
		}
	});
});
