import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getLockPath, LockBusyError, withSyncLock } from "../../src/core/lock.js";
import { getStateDir } from "../../src/platform/paths.js";

const repoRoot = path.resolve(__dirname, "../..");
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-lock-bundle-"));
const lockBundle = path.join(bundleDir, "lock.cjs");

// Child processes cannot import TypeScript directly, so bundle the real module once.
beforeAll(async () => {
	await build({
		entryPoints: [path.join(repoRoot, "src/core/lock.ts")],
		bundle: true,
		platform: "node",
		format: "cjs",
		outfile: lockBundle,
		logLevel: "error",
	});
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

function spawnHolder(repoDir: string, holdMs: number): ReturnType<typeof spawn> {
	return spawn(
		process.execPath,
		[
			"-e",
			`const { withSyncLock } = require(${JSON.stringify(lockBundle)});
withSyncLock(${JSON.stringify(repoDir)}, async () => {
  console.log("held");
  await new Promise((r) => setTimeout(r, ${holdMs}));
});`,
		],
		{ env: { ...process.env }, stdio: ["ignore", "pipe", "inherit"] },
	);
}

function waitForHeld(holder: ReturnType<typeof spawn>): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		holder.stdout?.on("data", (d) => {
			if (String(d).includes("held")) resolve();
		});
		holder.on("close", () => reject(new Error("holder exited early")));
	});
}

function readRecord(): { pid: number; host: string; ino?: string; birth?: string } {
	return JSON.parse(fs.readFileSync(`${getLockPath()}.pid`, "utf-8"));
}

/** Pid of a real process that has already exited. */
async function deadPid(): Promise<number> {
	const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
	await new Promise((r) => child.on("close", r));
	return child.pid as number;
}

/**
 * Runs `tamper` (JS using `fs` and `lockPath`) inside a real lock holder, then waits on the
 * observable compromise warning (generous cap) before letting the holder return.
 */
function repoDirOf(): string {
	return path.join(path.dirname(process.env.XDG_STATE_HOME as string), "repo");
}

function runCompromise(tamper: string): Promise<{ code: number; out: string }> {
	const script = `const fs = require("node:fs");
const { withSyncLock, getLockPath } = require(${JSON.stringify(lockBundle)});
const lockPath = getLockPath();
const warn = console.warn;
const seen = new Promise((r) => { console.warn = (...a) => { warn(...a); r(); }; });
withSyncLock(${JSON.stringify(repoDirOf())}, async () => {
  ${tamper}
  let cap;
  await Promise.race([seen, new Promise((r) => { cap = setTimeout(r, 30000); })]);
  clearTimeout(cap);
}, { updateMs: 1000 });`;
	return runChild(script, { XDG_STATE_HOME: process.env.XDG_STATE_HOME });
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
		const holder = spawnHolder(repoDir, 8000);
		try {
			await waitForHeld(holder);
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

	it("takes over promptly from a SIGKILLed holder", async () => {
		const holder = spawnHolder(repoDir, 60_000);
		await waitForHeld(holder);
		const closed = new Promise<void>((r) => holder.on("close", () => r()));
		holder.kill("SIGKILL");
		await closed;
		const started = Date.now();
		const result = await withSyncLock(repoDir, async () => "took over", { timeoutMs: 5000 });
		expect(result).toBe("took over");
		expect(Date.now() - started).toBeLessThan(3000);
		expect(fs.existsSync(getLockPath())).toBe(false);
	}, 20_000);

	it("times out an in-process queue wait instead of blocking forever", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const first = withSyncLock(repoDir, () => gate);
		const err = await withSyncLock(repoDir, async () => "never", { timeoutMs: 200 }).catch(
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(LockBusyError);
		expect((err as LockBusyError).holderPid).toBe(process.pid);
		release();
		await first;
		expect(await withSyncLock(repoDir, async () => "after")).toBe("after");
	});

	it("writes the pid file atomically with our pid while held", async () => {
		await withSyncLock(repoDir, async () => {
			expect(readRecord().pid).toBe(process.pid);
			expect(readRecord().host).toBe(os.hostname());
			const leftovers = fs.readdirSync(getStateDir()).filter((f) => f.endsWith(".tmp"));
			expect(leftovers).toEqual([]);
		});
		expect(fs.existsSync(`${getLockPath()}.pid`)).toBe(false);
	});

	it("does not remove a new holder's pid file or lock after being compromised", async () => {
		const res = await runCompromise(`
fs.rmSync(lockPath, { recursive: true, force: true });
fs.mkdirSync(lockPath);
const other = new Date(Date.now() - 30000);
fs.utimesSync(lockPath, other, other);
fs.writeFileSync(lockPath + ".pid", JSON.stringify({ pid: 4242424, host: "x" }));`);
		expect(res.code, res.out).toBe(0);
		expect(JSON.parse(fs.readFileSync(`${getLockPath()}.pid`, "utf-8")).pid).toBe(4242424);
		expect(fs.existsSync(getLockPath())).toBe(true);
	}, 60_000);

	it("removes its own stale lock dir when compromised by a mtime change", async () => {
		const res = await runCompromise(`
const t = new Date(Date.now() - 50000);
fs.utimesSync(lockPath, t, t);`);
		expect(res.code, res.out).toBe(0);
		expect(fs.existsSync(getLockPath())).toBe(false);
		expect(fs.existsSync(`${getLockPath()}.pid`)).toBe(false);
	}, 60_000);

	it("never reaps a live holder whose pid file was replaced by a dead pid", async () => {
		const holder = spawnHolder(repoDir, 60_000);
		try {
			await waitForHeld(holder);
			const dead = await deadPid();
			fs.writeFileSync(
				`${getLockPath()}.pid`,
				JSON.stringify({ pid: dead, host: os.hostname(), ino: "1", birth: "1" }),
			);
			const err = await withSyncLock(repoDir, async () => "never", { timeoutMs: 600 }).catch(
				(e: unknown) => e,
			);
			expect(err).toBeInstanceOf(LockBusyError);
			expect(fs.existsSync(getLockPath())).toBe(true);
			expect(holder.exitCode).toBeNull();
		} finally {
			holder.kill("SIGKILL");
		}
	}, 20_000);

	it("never reaps a dead holder recorded on a foreign host", async () => {
		const holder = spawnHolder(repoDir, 60_000);
		await waitForHeld(holder);
		const closed = new Promise<void>((r) => holder.on("close", () => r()));
		holder.kill("SIGKILL");
		await closed;
		const rec = readRecord();
		fs.writeFileSync(
			`${getLockPath()}.pid`,
			JSON.stringify({ ...rec, host: "other-host.invalid" }),
		);
		const err = await withSyncLock(repoDir, async () => "never", { timeoutMs: 600 }).catch(
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(LockBusyError);
		expect(fs.existsSync(getLockPath())).toBe(true);
	}, 20_000);

	it("ignores a non-finite updateMs", async () => {
		for (const updateMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
			const r = await withSyncLock(repoDir, async () => "ok", { updateMs });
			expect(r).toBe("ok");
		}
		expect(fs.existsSync(getLockPath())).toBe(false);
	});
});
