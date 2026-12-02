import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getLockPath, LockBusyError, withSyncLock } from "../../src/core/lock.js";
import { getStateDir } from "../../src/platform/paths.js";

const repoRoot = path.resolve(__dirname, "../..");
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-lock-bundle-"));
const lockBundle = path.join(bundleDir, "lock.cjs");

// Child processes cannot import TypeScript directly, so bundle the real module once.
beforeAll(() => {
	execFileSync(
		path.join(repoRoot, "node_modules", ".bin", "esbuild"),
		[
			path.join(repoRoot, "src/core/lock.ts"),
			"--bundle",
			"--platform=node",
			"--format=cjs",
			`--outfile=${lockBundle}`,
			"--log-level=error",
		],
		{ stdio: "inherit" },
	);
});

afterAll(() => {
	fs.rmSync(bundleDir, { recursive: true, force: true });
});

function runChild(script: string, env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["-e", script], {
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		child.stdout.on("data", (d) => {
			out += d;
		});
		child.stderr.on("data", (d) => {
			out += d;
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code: code ?? -1, out }));
	});
}

describe("withSyncLock", () => {
	let stateRoot: string;
	let repoDir: string;
	let prevState: string | undefined;

	beforeEach(() => {
		stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-lock-"));
		repoDir = path.join(stateRoot, "repo");
		fs.mkdirSync(repoDir);
		prevState = process.env.XDG_STATE_HOME;
		process.env.XDG_STATE_HOME = path.join(stateRoot, "state");
	});

	afterEach(() => {
		if (prevState === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = prevState;
		fs.rmSync(stateRoot, { recursive: true, force: true });
	});

	it("places the lock in the state dir, outside the sync repo", async () => {
		await withSyncLock(repoDir, async () => {
			expect(getLockPath()).toBe(path.join(getStateDir(), "sync.lock"));
			expect(fs.existsSync(getLockPath())).toBe(true);
			expect(getLockPath().startsWith(repoDir)).toBe(false);
		});
		expect(fs.existsSync(getLockPath())).toBe(false);
	});

	it("returns the value of fn and releases on throw", async () => {
		expect(await withSyncLock(repoDir, async () => 42)).toBe(42);
		await expect(
			withSyncLock(repoDir, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(fs.existsSync(getLockPath())).toBe(false);
	});

	it("is re-entrant within one process", async () => {
		const result = await withSyncLock(repoDir, async () =>
			withSyncLock(repoDir, async () => "inner", { timeoutMs: 200 }),
		);
		expect(result).toBe("inner");
	});

	it("serializes concurrent calls in one process", async () => {
		let active = 0;
		let maxActive = 0;
		const task = () =>
			withSyncLock(repoDir, async () => {
				active++;
				maxActive = Math.max(maxActive, active);
				await new Promise((r) => setTimeout(r, 50));
				active--;
			});
		await Promise.all([task(), task(), task()]);
		expect(maxActive).toBe(1);
	});

	it("reclaims a lock older than 120 seconds", async () => {
		const lockPath = getLockPath();
		fs.mkdirSync(lockPath, { recursive: true });
		const old = new Date(Date.now() - 200_000);
		fs.utimesSync(lockPath, old, old);
		const result = await withSyncLock(repoDir, async () => "reclaimed", { timeoutMs: 2000 });
		expect(result).toBe("reclaimed");
	});

	it("throws LockBusyError carrying the holder pid on timeout", async () => {
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const { withSyncLock } = require(${JSON.stringify(lockBundle)});
withSyncLock(${JSON.stringify(repoDir)}, async () => {
  console.log("held");
  await new Promise((r) => setTimeout(r, 8000));
});`,
			],
			{ env: { ...process.env }, stdio: ["ignore", "pipe", "inherit"] },
		);
		try {
			await new Promise<void>((resolve, reject) => {
				holder.stdout.on("data", (d) => {
					if (String(d).includes("held")) resolve();
				});
				holder.on("close", () => reject(new Error("holder exited early")));
			});
			const err = await withSyncLock(repoDir, async () => "never", { timeoutMs: 300 }).catch(
				(e: unknown) => e,
			);
			expect(err).toBeInstanceOf(LockBusyError);
			expect((err as LockBusyError).holderPid).toBe(holder.pid);
		} finally {
			holder.kill("SIGKILL");
		}
	}, 20_000);

	it("never overlaps two real processes inside the guarded section", async () => {
		const marker = path.join(stateRoot, "marker.log");
		const script = `const fs = require("node:fs");
const { withSyncLock } = require(${JSON.stringify(lockBundle)});
withSyncLock(${JSON.stringify(repoDir)}, async () => {
  fs.appendFileSync(${JSON.stringify(marker)}, "enter " + process.pid + "\\n");
  await new Promise((r) => setTimeout(r, 400));
  fs.appendFileSync(${JSON.stringify(marker)}, "exit " + process.pid + "\\n");
}, { timeoutMs: 15000 });`;
		const env = { XDG_STATE_HOME: process.env.XDG_STATE_HOME };
		const results = await Promise.all([runChild(script, env), runChild(script, env)]);
		for (const r of results) expect(r.code, r.out).toBe(0);
		const lines = fs.readFileSync(marker, "utf-8").trim().split("\n");
		expect(lines).toHaveLength(4);
		expect(lines[0]).toMatch(/^enter /);
		expect(lines[1]).toMatch(/^exit /);
		expect(lines[2]).toMatch(/^enter /);
		expect(lines[3]).toMatch(/^exit /);
		expect(lines[1]?.split(" ")[1]).toBe(lines[0]?.split(" ")[1]);
		expect(lines[3]?.split(" ")[1]).toBe(lines[2]?.split(" ")[1]);
	}, 30_000);
});
