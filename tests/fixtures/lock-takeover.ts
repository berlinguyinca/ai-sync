import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";
import { getLockPath, withSyncLock } from "../../src/core/lock.js";

const repoRoot = path.resolve(__dirname, "../..");

/** Bundles the real lock module for child processes, which cannot import TypeScript directly. */
export async function buildLockBundle(outfile: string): Promise<void> {
	await build({
		entryPoints: [path.join(repoRoot, "src/core/lock.ts")],
		bundle: true,
		platform: "node",
		format: "cjs",
		outfile,
		logLevel: "error",
	});
}

/** Spawns a child that holds the sync lock for `repoDir` for `holdMs`, printing "held" first. */
export function spawnHolder(
	lockBundle: string,
	repoDir: string,
	holdMs: number,
): ReturnType<typeof spawn> {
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

export function waitForHeld(holder: ReturnType<typeof spawn>): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		holder.stdout?.on("data", (d) => {
			if (String(d).includes("held")) resolve();
		});
		holder.on("close", () => reject(new Error("holder exited early")));
	});
}

export interface TakeoverResult {
	/** Value returned by the guarded section that took over the lock. */
	result: string;
	/** Wall time from the holder's death to the takeover completing. */
	durationMs: number;
	/** Whether the lock file is still present after the takeover released it. */
	lockLeft: boolean;
}

/**
 * Real-process scenario: a child holds the sync lock, is SIGKILLed, and this process takes the
 * lock over. Shared by the behavioural test (tests/core/lock.test.ts) and the timing test
 * (tests/perf/core/lock.perf.test.ts) so the setup lives in one place.
 */
export async function runSigkillTakeover(): Promise<TakeoverResult> {
	const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-takeover-bundle-"));
	const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-takeover-"));
	const prevState = process.env.XDG_STATE_HOME;
	try {
		const lockBundle = path.join(bundleDir, "lock.cjs");
		await buildLockBundle(lockBundle);
		const repoDir = path.join(stateRoot, "repo");
		fs.mkdirSync(repoDir);
		process.env.XDG_STATE_HOME = path.join(stateRoot, "state");
		const holder = spawnHolder(lockBundle, repoDir, 60_000);
		await waitForHeld(holder);
		const closed = new Promise<void>((r) => holder.on("close", () => r()));
		holder.kill("SIGKILL");
		await closed;
		const started = Date.now();
		const result = await withSyncLock(repoDir, async () => "took over", { timeoutMs: 5000 });
		const durationMs = Date.now() - started;
		return { result, durationMs, lockLeft: fs.existsSync(getLockPath()) };
	} finally {
		if (prevState === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = prevState;
		fs.rmSync(stateRoot, { recursive: true, force: true });
		fs.rmSync(bundleDir, { recursive: true, force: true });
	}
}
