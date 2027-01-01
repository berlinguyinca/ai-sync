import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleDaemonTick, tickExitCode } from "../../../src/cli/commands/daemon.js";
import { handlePull } from "../../../src/cli/commands/pull.js";
import { handlePush } from "../../../src/cli/commands/push.js";
import { registerStatusCommand } from "../../../src/cli/commands/status.js";
import { daemonSummary, formatDaemonSummary } from "../../../src/core/daemon/summary.js";
import { readDaemonState, type TickResult, tick } from "../../../src/core/daemon/tick.js";
import { getEnabledEnvironmentInstances } from "../../../src/core/env-config.js";
import { withSyncLock } from "../../../src/core/lock.js";
import { migrateToV2 } from "../../../src/core/migration.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]): Promise<string> =>
	(await run("git", args, { cwd })).stdout.trim();
const read = (f: string) => fs.readFile(f, "utf8");
// Built from fragments so no literal credential-shaped string sits in the repo.
const ghToken = ["gh", "p_", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"].join("");

interface Machine {
	home: string;
	repoDir: string;
}

const ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"XDG_CONFIG_HOME",
	"XDG_STATE_HOME",
	"CODEX_HOME",
	"PI_CODING_AGENT_DIR",
	"AI_SYNC_INSTALL_DIR",
] as const;

let fx: SyncFixture;
let root: string;
let a: Machine;
let b: Machine;
const saved: Record<string, string | undefined> = {};
let savedExit: typeof process.exitCode;

/** Points every home-derived path at `m` for the duration of `fn` (one process, two machines). */
async function as<T>(m: Machine, fn: () => Promise<T>): Promise<T> {
	const before = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
	Object.assign(process.env, {
		HOME: m.home,
		USERPROFILE: m.home,
		XDG_CONFIG_HOME: path.join(m.home, ".config"),
		XDG_STATE_HOME: path.join(m.home, ".local", "state"),
		CODEX_HOME: path.join(m.home, ".codex"),
		PI_CODING_AGENT_DIR: path.join(m.home, ".pi", "agent"),
		AI_SYNC_INSTALL_DIR: path.join(m.home, "install"),
	});
	try {
		return await fn();
	} finally {
		for (const k of ENV_KEYS) {
			if (before[k] === undefined) delete process.env[k];
			else process.env[k] = before[k];
		}
	}
}

async function machine(name: string, repoDir: string): Promise<Machine> {
	const home = path.join(root, name);
	await fs.mkdir(path.join(home, ".codex"), { recursive: true });
	await fs.mkdir(path.join(home, ".claude"), { recursive: true });
	await fs.mkdir(path.join(home, "install"), { recursive: true });
	await fs.writeFile(path.join(home, "install", ".environments.json"), '["claude","codex"]');
	return { home, repoDir };
}

async function writeRule(repo: string, id: string, body: string): Promise<void> {
	const dir = path.join(repo, "policy", "rules");
	await fs.mkdir(dir, { recursive: true });
	const fm = `id: ${id}\nharnesses: [all]\nprovenance:\n  source: import:claude\n  addedAt: 2026-01-01T00:00:00Z\n`;
	await fs.writeFile(path.join(dir, `${id}.md`), `---\n${fm}---\n${body}\n`);
}

const tickOn = (m: Machine, over: { lockTimeoutMs?: number } = {}): Promise<TickResult> =>
	as(m, () => tick({ repoDir: m.repoDir, lockTimeoutMs: 100, ...over }));
const remoteHead = () => git(fx.remoteDir, "rev-parse", "refs/heads/main");
const commitCount = (repo: string) => git(repo, "rev-list", "--count", "HEAD");

beforeEach(async () => {
	for (const k of ENV_KEYS) saved[k] = process.env[k];
	savedExit = process.exitCode;
	process.exitCode = undefined;
	fx = await createSyncFixture();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "daemon-tick-"));
	const bRepo = path.join(root, "b-repo");
	await git(root, "clone", fx.remoteDir, bRepo);
	a = await machine("a-home", fx.repoDir);
	b = await machine("b-home", bRepo);
});

afterEach(async () => {
	for (const k of ENV_KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	process.exitCode = savedExit;
	await fs.rm(root, { recursive: true, force: true });
	await fx.cleanup();
});

describe("daemon tick", () => {
	it("propagates a rule added on A to B's AGENTS.md after one tick each", async () => {
		await tickOn(b); // settle B at the initial head
		await writeRule(a.repoDir, "style", "Be terse.");
		const first = await tickOn(a);
		expect(first).toEqual({ kind: "pushed", files: expect.any(Number) });
		expect(await git(fx.remoteDir, "ls-tree", "-r", "--name-only", "main")).toContain(
			"policy/rules/style.md",
		);
		const second = await tickOn(b);
		expect(second.kind).toBe("pulled");
		const agents = await read(path.join(b.home, ".codex", "AGENTS.md"));
		expect(agents).toContain("<!-- ai-sync:rule style -->");
		expect(agents).toContain("Be terse.");
	});

	it("reports blocked and neither pulls nor pushes when an env holds a secret", async () => {
		await fs.writeFile(path.join(a.home, ".codex", "config.toml"), `token = "${ghToken}"\n`);
		const before = await remoteHead();
		const result = await tickOn(a);
		expect(result.kind).toBe("blocked");
		expect(JSON.stringify(result)).not.toContain(ghToken);
		expect(await remoteHead()).toBe(before);
	});

	it("returns idle and makes no commits when nothing changed", async () => {
		await writeRule(a.repoDir, "style", "Be terse.");
		await tickOn(a);
		const headBefore = await remoteHead();
		const localBefore = await commitCount(a.repoDir);
		expect(await tickOn(a)).toEqual({ kind: "idle" });
		expect(await tickOn(a)).toEqual({ kind: "idle" });
		expect(await commitCount(a.repoDir)).toBe(localBefore);
		expect(await remoteHead()).toBe(headBefore);
	});

	it("records state: remote head, time, result", async () => {
		await writeRule(a.repoDir, "style", "Be terse.");
		await tickOn(a);
		const state = await as(a, () => readDaemonState());
		expect(state.lastRemoteHead).toBe(await remoteHead());
		expect(state.lastResult).toBe("pushed");
		expect(Date.parse(state.lastTickAt ?? "")).not.toBeNaN();
		const stat = await fs.stat(
			path.join(a.home, ".local", "state", "ai-sync", "daemon-state.json"),
		);
		expect(stat.mode & 0o777).toBe(0o600);
	});

	it("returns busy without touching state when another process holds the lock", async () => {
		let release!: () => void;
		let held!: () => void;
		const holding = new Promise<void>((r) => {
			held = r;
		});
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const holder = as(a, () =>
			withSyncLock(a.repoDir, async () => {
				held();
				await gate;
			}),
		);
		await holding;
		try {
			expect(await tickOn(a, { lockTimeoutMs: 50 })).toEqual({ kind: "busy" });
			expect(await as(a, () => readDaemonState())).toEqual({});
			await as(a, () => handleDaemonTick({ repoPath: a.repoDir, lockTimeoutMs: 50 }));
			expect(process.exitCode).toBe(0);
		} finally {
			release();
			await holder;
		}
	});

	it("blocks, pushes nothing and exits non-zero when ingest would publish a secret", async () => {
		await writeRule(a.repoDir, "leaky", `token ${ghToken}`);
		const before = await remoteHead();
		const result = await tickOn(a);
		expect(result.kind).toBe("blocked");
		if (result.kind === "blocked") {
			expect(result.findings[0]?.path).toBe("policy/rules/leaky.md");
			expect(JSON.stringify(result)).not.toContain(ghToken);
		}
		expect(await remoteHead()).toBe(before);
		expect(tickExitCode(result)).toBe(1);
		expect((await as(a, () => readDaemonState())).lastResult).toBe("blocked");
	});

	it("reports a pull conflict, applies nothing and does not advance the stored head", async () => {
		await fs.writeFile(path.join(b.repoDir, "README.md"), "from B\n");
		await git(b.repoDir, "commit", "-am", "B edit");
		await git(b.repoDir, "push", "origin", "main");
		await fs.writeFile(path.join(a.repoDir, "README.md"), "from A\n");
		await git(a.repoDir, "commit", "-am", "A edit");
		const result = await tickOn(a);
		expect(result).toEqual({ kind: "conflict", files: ["README.md"] });
		expect((await as(a, () => readDaemonState())).lastRemoteHead).toBeUndefined();
		expect(await git(a.repoDir, "status", "--porcelain")).toBe("");
		expect(await git(a.repoDir, "log", "--format=%s", "-1")).toBe("A edit");
	});

	it("records an error and keeps retrying the pull when the remote is unreachable", async () => {
		await git(a.repoDir, "remote", "set-url", "origin", path.join(root, "missing.git"));
		const result = await tickOn(a);
		expect(result.kind).toBe("error");
		const state = await as(a, () => readDaemonState());
		expect(state.lastResult).toBe("error");
		expect(state.lastError).toBeTruthy();
		expect(state.lastRemoteHead).toBeUndefined();
		await as(a, () => handleDaemonTick({ repoPath: a.repoDir }));
		expect(process.exitCode).toBe(1);
	});

	it("a lagging machine pulls first, so a stale ingest never overwrites remote policy", async () => {
		await tickOn(b);
		await writeRule(a.repoDir, "style", "Be terse.");
		await tickOn(a);
		await writeRule(b.repoDir, "extra", "Extra rule.");
		const result = await tickOn(b);
		expect(result.kind).toBe("pushed");
		const files = await git(fx.remoteDir, "ls-tree", "-r", "--name-only", "main");
		expect(files).toContain("policy/rules/style.md");
		expect(files).toContain("policy/rules/extra.md");
	});

	it("treats a corrupt state file as empty and pulls", async () => {
		const dir = path.join(a.home, ".local", "state", "ai-sync");
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, "daemon-state.json"), '{"lastRemoteHead":123}');
		expect(await as(a, () => readDaemonState())).toMatchObject({ lastRemoteHead: undefined });
		await fs.writeFile(path.join(dir, "daemon-state.json"), "[]");
		expect(await as(a, () => readDaemonState())).toEqual({});
	});

	it("stores the head it holds, so a commit landing after the tick is pulled next time", async () => {
		await writeRule(a.repoDir, "style", "Be terse.");
		await tickOn(a);
		await tickOn(b);
		await writeRule(b.repoDir, "later", "Later rule.");
		await tickOn(b);
		expect((await as(a, () => readDaemonState())).lastRemoteHead).not.toBe(await remoteHead());
		expect((await tickOn(a)).kind).toBe("pulled");
		expect(await read(path.join(a.home, ".codex", "AGENTS.md"))).toContain("Later rule.");
	});

	it("reports a per-file pull conflict as a conflict and publishes nothing", async () => {
		await fs.mkdir(path.join(b.home, ".claude"), { recursive: true });
		await fs.writeFile(path.join(b.home, ".claude", "CLAUDE.md"), "base\n");
		await tickOn(a);
		await fs.writeFile(path.join(a.home, ".claude", "CLAUDE.md"), "base\n");
		await tickOn(a);
		await tickOn(b);
		await fs.writeFile(path.join(a.home, ".claude", "CLAUDE.md"), "from A\n");
		await fs.writeFile(path.join(b.home, ".claude", "CLAUDE.md"), "from B\n");
		expect((await tickOn(b)).kind).toBe("pushed");
		const before = await remoteHead();
		const result = await tickOn(a);
		expect(result.kind).toBe("conflict");
		expect(await remoteHead()).toBe(before);
		expect(tickExitCode(result)).toBe(1);
	});

	describe("a file changed on both sides", () => {
		const claudeMd = (m: Machine) => path.join(m.home, ".claude", "CLAUDE.md");
		const published = () => git(fx.remoteDir, "show", "main:CLAUDE.md");

		/** Both machines synced CLAUDE.md; then A and B changed it and B published first. */
		async function diverge(): Promise<void> {
			await fs.writeFile(claudeMd(a), "base\n");
			await tickOn(a);
			await tickOn(b);
			await fs.writeFile(claudeMd(a), "from A\n");
			await fs.writeFile(claudeMd(b), "from B\n");
			expect((await tickOn(b)).kind).toBe("pushed");
		}

		it("stays held on every tick while other changes still arrive", async () => {
			await diverge();
			expect(await tickOn(a)).toEqual({ kind: "conflict", files: ["CLAUDE.md"] });
			await fs.mkdir(path.join(b.home, ".claude", "agents"), { recursive: true });
			await fs.writeFile(path.join(b.home, ".claude", "agents", "new.md"), "agent\n");
			await tickOn(b);
			const before = await remoteHead();
			for (let i = 0; i < 2; i++) {
				expect(await tickOn(a)).toEqual({ kind: "conflict", files: ["CLAUDE.md"] });
			}
			expect(await remoteHead()).toBe(before);
			expect(await published()).toContain("from B");
			expect(await read(claudeMd(a))).toBe("from A\n");
			expect(await read(path.join(a.home, ".claude", "agents", "new.md"))).toBe("agent\n");
			const lines = formatDaemonSummary(
				await as(a, () => daemonSummary({ platform: "win32", repoDir: a.repoDir })),
			);
			expect(lines.join("\n")).toContain("CLAUDE.md");
		});

		it("is listed by the status command for the repo it is pointed at", async () => {
			await diverge();
			await tickOn(a);
			const lines: string[] = [];
			const log = console.log;
			console.log = (...args: unknown[]) => void lines.push(args.join(" "));
			try {
				const program = new Command();
				registerStatusCommand(program);
				await as(a, () =>
					program.parseAsync(
						["status", "--repo-path", a.repoDir, "--claude-dir", path.dirname(claudeMd(a))],
						{ from: "user" },
					),
				);
			} finally {
				console.log = log;
			}
			const text = lines.join("\n");
			expect(text).toMatch(/Daemon:[\s\S]*CLAUDE\.md/);
		});

		it("is held when a manual pull saw the conflict first", async () => {
			await diverge();
			await as(a, () => handlePull({ repoPath: a.repoDir, noProvision: true }));
			expect(await tickOn(a)).toEqual({ kind: "conflict", files: ["CLAUDE.md"] });
			expect(await published()).toContain("from B");
		});

		it("continues after a manual push published the local version", async () => {
			await diverge();
			await tickOn(a);
			await as(a, () => handlePush({ repoPath: a.repoDir, skipDiscovery: true }));
			expect(await published()).toContain("from A");
			// An edit right after it, before any tick, is an ordinary change again.
			await fs.writeFile(claudeMd(a), "later\n");
			expect((await tickOn(a)).kind).toBe("pushed");
		});

		it("continues after a forced pull took the repo's version", async () => {
			await diverge();
			await tickOn(a);
			await as(a, () => handlePull({ repoPath: a.repoDir, noProvision: true, force: true }));
			expect(await read(claudeMd(a))).toBe("from B\n");
			await fs.writeFile(claudeMd(a), "later\n");
			expect((await tickOn(a)).kind).toBe("pushed");
		});

		it("is held when the other machine deleted the file, until a forced pull deletes it", async () => {
			await fs.writeFile(claudeMd(a), "base\n");
			await tickOn(a);
			await tickOn(b);
			await fs.rm(claudeMd(b));
			await tickOn(b);
			await fs.writeFile(claudeMd(a), "from A\n");
			for (let i = 0; i < 2; i++) expect((await tickOn(a)).kind).toBe("conflict");
			await expect(published()).rejects.toThrow();
			// Never synced, so a forced pull must leave it alone.
			const own = path.join(a.home, ".claude", "agents", "own.md");
			await fs.mkdir(path.dirname(own), { recursive: true });
			await fs.writeFile(own, "own\n");
			const pulled = await as(a, () =>
				handlePull({ repoPath: a.repoDir, noProvision: true, force: true }),
			);
			expect(pulled.backupDir).not.toBe("");
			await expect(fs.access(claudeMd(a))).rejects.toThrow();
			expect(await read(own)).toBe("own\n");
			expect((await tickOn(a)).kind).toBe("pushed");
			await expect(published()).rejects.toThrow();
		});

		it("is still held after the sync repo moved to the v2 layout", async () => {
			await diverge();
			await tickOn(a);
			await as(a, () => migrateToV2(a.repoDir));
			expect(await tickOn(a)).toEqual({ kind: "conflict", files: ["claude/CLAUDE.md"] });
			expect(await git(fx.remoteDir, "show", "main:claude/CLAUDE.md")).toContain("from B");
		});

		it("stays held in a v3 sync repo", async () => {
			await tickOn(a);
			await fs.writeFile(path.join(a.repoDir, ".sync-version"), "3\n");
			await git(a.repoDir, "add", ".sync-version");
			await git(a.repoDir, "commit", "-m", "v3");
			await git(a.repoDir, "push", "origin", "main");
			await diverge();
			for (let i = 0; i < 2; i++) {
				expect(await tickOn(a)).toEqual({ kind: "conflict", files: ["CLAUDE.md"] });
			}
			expect(await published()).toContain("from B");
		});

		describe("in a v2 repo", () => {
			const inRepo = () => git(fx.remoteDir, "ls-tree", "-r", "--name-only", "main", "claude/");
			const publishFromB = async (msg: string) => {
				await git(b.repoDir, "add", "-A");
				await git(b.repoDir, "commit", "-m", msg);
				await git(b.repoDir, "push", "origin", "main");
			};

			beforeEach(async () => {
				await fs.writeFile(claudeMd(a), "base\n");
				await tickOn(a);
				await as(a, () => migrateToV2(a.repoDir));
				await tickOn(a);
				await git(b.repoDir, "pull", "-q", "origin", "main");
			});

			it("holds an edited file when the tool's last repo file was deleted, until a forced pull", async () => {
				await fs.writeFile(claudeMd(a), "from A\n");
				await git(b.repoDir, "rm", "-rq", "claude");
				await publishFromB("drop claude files");
				for (let i = 0; i < 2; i++) {
					expect(await tickOn(a)).toEqual({ kind: "conflict", files: ["claude/CLAUDE.md"] });
				}
				expect(await inRepo()).toBe("");
				expect(await read(claudeMd(a))).toBe("from A\n");
				await as(a, () => handlePull({ repoPath: a.repoDir, noProvision: true, force: true }));
				await expect(fs.access(claudeMd(a))).rejects.toThrow();
				expect((await tickOn(a)).kind).not.toBe("conflict");
				expect(await inRepo()).toBe("");
			});

			it("applies the deletion of a tool's last repo file to an unedited copy, with a backup", async () => {
				const own = path.join(a.home, ".claude", "agents", "own.md");
				await fs.mkdir(path.dirname(own), { recursive: true });
				await fs.writeFile(own, "own\n");
				await git(b.repoDir, "rm", "-rq", "claude");
				await publishFromB("drop claude files");
				const pulled = await as(a, () => handlePull({ repoPath: a.repoDir, noProvision: true }));
				await expect(fs.access(claudeMd(a))).rejects.toThrow();
				expect(await read(path.join(pulled.backupDir, "claude", "CLAUDE.md"))).toBe("base\n");
				expect(await read(own)).toBe("own\n");
			});

			it("a forced pull applies a deletion that a failed pull of the tool missed", async () => {
				await fs.writeFile(claudeMd(a), "from A\n");
				await git(b.repoDir, "rm", "-q", "claude/CLAUDE.md");
				await fs.mkdir(path.join(b.repoDir, "claude", "agents"), { recursive: true });
				await fs.writeFile(path.join(b.repoDir, "claude", "agents", "new.md"), "agent\n");
				await publishFromB("swap files");
				// A plain file where the pull needs a directory fails the whole tool.
				const agents = path.join(a.home, ".claude", "agents");
				await fs.writeFile(agents, "in the way\n");
				expect((await tickOn(a)).kind).toBe("error");
				await fs.rm(agents);
				await as(a, () => handlePull({ repoPath: a.repoDir, noProvision: true, force: true }));
				expect(await read(path.join(agents, "new.md"))).toBe("agent\n");
				await expect(fs.access(claudeMd(a))).rejects.toThrow();
				expect((await tickOn(a)).kind).not.toBe("conflict");
				expect(await inRepo()).toBe("claude/agents/new.md");
			});

			it("status lists only holds that stop the daemon: this repo, enabled tools", async () => {
				await fs.writeFile(claudeMd(a), "from A\n");
				await fs.writeFile(path.join(b.repoDir, "claude", "CLAUDE.md"), "from B\n");
				await publishFromB("edit");
				expect((await tickOn(a)).kind).toBe("conflict");
				const held = async (repoDir: string) =>
					(await as(a, () => daemonSummary({ platform: "win32", repoDir }))).held;
				expect(await held(a.repoDir)).toEqual(["claude/CLAUDE.md"]);
				expect(await held(b.repoDir)).toEqual([]);
				expect(await held(path.join(root, "no-such-repo"))).toEqual([]);
				await fs.writeFile(path.join(a.home, "install", ".environments.json"), '["codex"]');
				expect(await held(a.repoDir)).toEqual([]);
			});
		});

		it("is held when a dry-run pull of a flat repo saw the conflict first", async () => {
			await diverge();
			await as(a, () => handlePull({ repoPath: a.repoDir, noProvision: true, dryRun: true }));
			expect((await tickOn(a)).kind).toBe("conflict");
			expect(await published()).toContain("from B");
		});

		it("reports a secret first: it stops the push whatever happens to the conflict", async () => {
			await diverge();
			await tickOn(a);
			await fs.mkdir(path.join(a.home, ".claude", "agents"), { recursive: true });
			await fs.writeFile(path.join(a.home, ".claude", "agents", "s.md"), `t = "${ghToken}"\n`);
			const before = await remoteHead();
			expect((await tickOn(a)).kind).toBe("blocked");
			expect(await remoteHead()).toBe(before);
		});

		it("keeps the hold of a tool that is turned off, without stopping the others", async () => {
			await diverge();
			await tickOn(a);
			await as(a, () => migrateToV2(a.repoDir));
			const codex = await as(a, async () =>
				getEnabledEnvironmentInstances().filter((e) => e.id === "codex"),
			);
			const result = await as(a, () => tick({ repoDir: a.repoDir, environments: codex }));
			expect(result.kind).not.toBe("conflict");
			expect((await tickOn(a)).kind).toBe("conflict");
		});

		it("publishes nothing when the list of held files is unreadable", async () => {
			await diverge();
			await tickOn(a);
			const file = path.join(a.home, ".local", "state", "ai-sync", "held-conflicts.json");
			await fs.writeFile(file, "{ broken");
			const before = await remoteHead();
			const result = await tickOn(a);
			expect(result.kind).toBe("error");
			expect(JSON.stringify(result)).toContain("held-conflicts.json");
			expect(await remoteHead()).toBe(before);
			const summary = await as(a, () => daemonSummary({ platform: "win32", repoDir: a.repoDir }));
			expect(summary.warnings.join()).toContain("held conflicts");
		});
	});

	it("still gates first-enable when ctx.claudeDir is set: a secret blocks the tick", async () => {
		const custom = path.join(a.home, "custom-claude");
		await fs.mkdir(custom, { recursive: true });
		await fs.writeFile(path.join(a.home, ".codex", "config.toml"), `token = "${ghToken}"\n`);
		const before = await remoteHead();
		const result = await as(a, () =>
			tick({ repoDir: a.repoDir, lockTimeoutMs: 100, claudeDir: custom }),
		);
		expect(result.kind).toBe("blocked");
		expect(await remoteHead()).toBe(before);
	});

	describe("per-environment first-enable hold", () => {
		const remoteFiles = () => git(fx.remoteDir, "ls-tree", "-r", "--name-only", "main");
		const pushedClaudeFile = async (marker: string): Promise<boolean> => {
			const files = (await remoteFiles()).split("\n");
			return files.some((f) => f.includes(marker));
		};

		it("holds only the secret env: the clean env still syncs, result is blocked, next tick blocks again", async () => {
			await fs.writeFile(path.join(a.home, ".codex", "config.toml"), `token = "${ghToken}"\n`);
			await fs.writeFile(path.join(a.home, ".claude", "CLAUDE.md"), "healthy-env-marker\n");
			const before = await remoteHead();
			const result = await tickOn(a);
			expect(result.kind).toBe("blocked");
			expect(JSON.stringify(result)).not.toContain(ghToken);
			// healthy claude env synced in the same tick
			expect(await remoteHead()).not.toBe(before);
			expect(await git(fx.remoteDir, "show", "main:CLAUDE.md").catch(() => "")).toContain(
				"healthy-env-marker",
			);
			// nothing of the held env was pushed
			const files = await remoteFiles();
			expect(files).not.toMatch(/codex\/config\.toml/);
			expect(await git(fx.remoteDir, "grep", "-c", ghToken, "main").catch(() => "none")).toBe(
				"none",
			);
			expect(tickExitCode(result)).toBe(1);
			// re-gated, reported again
			expect((await tickOn(a)).kind).toBe("blocked");
			expect(await pushedClaudeFile("codex/config.toml")).toBe(false);
		});

		it("a non-secret first-enable failure holds only that env and returns error", async () => {
			await fs.writeFile(path.join(a.home, ".claude", "CLAUDE.md"), "healthy-env-marker\n");
			// an unreadable mirrored file makes the codex first-enable scan throw (not a secret finding)
			const cfg = path.join(a.home, ".codex", "config.toml");
			await fs.writeFile(cfg, "model = 'x'\n");
			await fs.chmod(cfg, 0o000);
			const result = await tickOn(a).finally(() => fs.chmod(cfg, 0o600));
			expect(result.kind).toBe("error");
			if (result.kind === "error") expect(result.message).toContain("first-enable:");
			expect(await git(fx.remoteDir, "show", "main:CLAUDE.md").catch(() => "")).toContain(
				"healthy-env-marker",
			);
			expect(tickExitCode(result)).toBe(1);
		});
	});
});
