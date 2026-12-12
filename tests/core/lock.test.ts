import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getLockPath, LockBusyError, sameId, withSyncLock } from "../../src/core/lock.js";
import { getStateDir } from "../../src/platform/paths.js";
import {
	buildLockBundle,
	runSigkillTakeover,
	spawnHolder,
	waitForHeld,
} from "../fixtures/lock-takeover.js";

const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-lock-bundle-"));
const lockBundle = path.join(bundleDir, "lock.cjs");

// Child processes cannot import TypeScript directly, so bundle the real module once.
beforeAll(async () => {
	await buildLockBundle(lockBundle);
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

function readRecord(): { pid: number; host: string; ino?: string; birth?: string } {
	return JSON.parse(fs.readFileSync(`${getLockPath()}.pid`, "utf-8"));
}

/**
 * Ages the lock dir's heartbeat (mtime) by `ms`, as if its dead holder last refreshed it then.
 *
 * On APFS/BSD, utimes with an mtime earlier than the birthtime also moves the birthtime back to
 * that mtime (Linux keeps btime). The dir then no longer matches the identity its holder
 * recorded, which is not what happens to a real lock whose heartbeat merely stopped: that holder
 * created the dir at least `ms` ago. In exactly that case, re-bind the record to the dir's
 * rewritten birthtime; everywhere else this is a plain utimes.
 */
function ageLock(ms: number): void {
	const lockPath = getLockPath();
	const t = new Date(Date.now() - ms);
	fs.utimesSync(lockPath, t, t);
	const st = fs.statSync(lockPath, { bigint: true });
	const rec = readRecord();
	const birthRewritten =
		rec.birth !== undefined && st.birthtimeNs === st.mtimeNs && st.birthtimeNs < BigInt(rec.birth);
	if (birthRewritten) {
		fs.writeFileSync(`${lockPath}.pid`, JSON.stringify({ ...rec, birth: String(st.birthtimeNs) }));
	}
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
		const holder = spawnHolder(lockBundle, repoDir, 8000);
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

	it("takes over from a SIGKILLed holder", async () => {
		const { result, lockLeft } = await runSigkillTakeover();
		expect(result).toBe("took over");
		expect(lockLeft).toBe(false);
	}, 30_000);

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
		// Shift mtime forward: backdating it below the birthtime would also rewrite the birthtime
		// on APFS/BSD and make our own dir look like a successor's (see ageLock).
		const res = await runCompromise(`
const t = new Date(Date.now() + 50000);
fs.utimesSync(lockPath, t, t);`);
		expect(res.code, res.out).toBe(0);
		expect(fs.existsSync(getLockPath())).toBe(false);
		expect(fs.existsSync(`${getLockPath()}.pid`)).toBe(false);
	}, 60_000);

	it("never reaps a live holder whose pid file was replaced by a dead pid", async () => {
		const holder = spawnHolder(lockBundle, repoDir, 60_000);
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
		const holder = spawnHolder(lockBundle, repoDir, 60_000);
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
	/** Spawns a holder, SIGKILLs it and waits for exit; its lock dir and record stay behind. */
	async function killedHolder(): Promise<void> {
		const holder = spawnHolder(lockBundle, repoDir, 60_000);
		await waitForHeld(holder);
		const closed = new Promise<void>((r) => holder.on("close", () => r()));
		holder.kill("SIGKILL");
		await closed;
	}

	it("never reaps a dead holder whose record has no birthtime identity (birth 0)", async () => {
		await killedHolder();
		fs.writeFileSync(`${getLockPath()}.pid`, JSON.stringify({ ...readRecord(), birth: "0" }));
		const err = await withSyncLock(repoDir, async () => "never", { timeoutMs: 600 }).catch(
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(LockBusyError);
		expect(fs.existsSync(getLockPath())).toBe(true);
	}, 20_000);

	it("never reaps a dead holder whose record has no birth field", async () => {
		await killedHolder();
		const { birth: _birth, ...rest } = readRecord();
		fs.writeFileSync(`${getLockPath()}.pid`, JSON.stringify(rest));
		const err = await withSyncLock(repoDir, async () => "never", { timeoutMs: 600 }).catch(
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(LockBusyError);
	}, 20_000);

	it("recovers a SIGKILLed holder with a 70 s old heartbeat using the default timeout", async () => {
		await killedHolder();
		ageLock(70_000);
		expect(await withSyncLock(repoDir, async () => "recovered")).toBe("recovered");
		expect(fs.existsSync(getLockPath())).toBe(false);
	}, 20_000);

	it("does not reap a dead holder's lock dir past the reap cap", async () => {
		await killedHolder();
		ageLock(110_000);
		const err = await withSyncLock(repoDir, async () => "never", { timeoutMs: 600 }).catch(
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(LockBusyError);
	}, 20_000);

	it("sameId requires ino and a real, equal birthtime", () => {
		expect(sameId({ ino: "1", birth: "5" }, { ino: "1", birth: "5" })).toBe(true);
		expect(sameId({ ino: "1", birth: "5" }, { ino: "1", birth: "6" })).toBe(false);
		expect(sameId({ ino: "1", birth: "5" }, { ino: "2", birth: "5" })).toBe(false);
		expect(sameId({ ino: "1", birth: "0" }, { ino: "1", birth: "0" })).toBe(false);
		expect(sameId({ ino: "1" }, { ino: "1" })).toBe(false);
		expect(sameId({}, {})).toBe(false);
	});

	describe("in-process compromise", () => {
		let warnings: string[];
		let realWarn: typeof console.warn;

		beforeEach(() => {
			warnings = [];
			realWarn = console.warn;
			console.warn = (...a: unknown[]) => {
				warnings.push(a.join(" "));
			};
		});
		afterEach(() => {
			console.warn = realWarn;
		});

		async function untilCompromised(): Promise<void> {
			const stop = Date.now() + 20_000;
			while (warnings.length === 0 && Date.now() < stop)
				await new Promise((r) => setTimeout(r, 50));
			expect(warnings.join("\n")).toContain("compromised");
		}

		it("removes its own dir after a mtime change compromises it", async () => {
			await withSyncLock(
				repoDir,
				async () => {
					// Forward shift: an mtime below the birthtime rewrites it on APFS/BSD (see ageLock).
					const t = new Date(Date.now() + 50_000);
					fs.utimesSync(getLockPath(), t, t);
					await untilCompromised();
				},
				{ updateMs: 1000 },
			);
			expect(fs.existsSync(getLockPath())).toBe(false);
		}, 30_000);

		it("leaves a successor's lock dir alone when ours was replaced", async () => {
			await withSyncLock(
				repoDir,
				async () => {
					fs.rmSync(getLockPath(), { recursive: true, force: true });
					fs.mkdirSync(getLockPath());
					const other = new Date(Date.now() - 30_000);
					fs.utimesSync(getLockPath(), other, other);
					await untilCompromised();
				},
				{ updateMs: 1000 },
			);
			expect(fs.existsSync(getLockPath())).toBe(true);
		}, 30_000);

		it("releases the lock and rethrows when the pid file cannot be written", async () => {
			const blocker = `${getLockPath()}.pid.${process.pid}.tmp`;
			fs.mkdirSync(path.dirname(blocker), { recursive: true });
			fs.mkdirSync(blocker);
			await expect(withSyncLock(repoDir, async () => "never")).rejects.toThrow();
			expect(fs.existsSync(getLockPath())).toBe(false);
			fs.rmSync(blocker, { recursive: true });
			expect(await withSyncLock(repoDir, async () => "ok")).toBe("ok");
		});
	});
});
