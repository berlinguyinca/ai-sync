import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getLockPath, withSyncLock } from "../../../src/core/lock.js";

const repoRoot = path.resolve(__dirname, "../../..");
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-lock-perf-"));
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

describe("withSyncLock performance", () => {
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

	it("takes over promptly from a SIGKILLed holder", async () => {
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const { withSyncLock } = require(${JSON.stringify(lockBundle)});
withSyncLock(${JSON.stringify(repoDir)}, async () => {
  console.log("held");
  await new Promise((r) => setTimeout(r, 60000));
});`,
			],
			{ env: { ...process.env }, stdio: ["ignore", "pipe", "inherit"] },
		);
		await new Promise<void>((resolve, reject) => {
			holder.stdout?.on("data", (d) => {
				if (String(d).includes("held")) resolve();
			});
			holder.on("close", () => reject(new Error("holder exited early")));
		});
		const closed = new Promise<void>((r) => holder.on("close", () => r()));
		holder.kill("SIGKILL");
		await closed;
		const started = Date.now();
		const result = await withSyncLock(repoDir, async () => "took over", { timeoutMs: 5000 });
		expect(result).toBe("took over");
		expect(Date.now() - started).toBeLessThan(3000);
		expect(fs.existsSync(getLockPath())).toBe(false);
	}, 20_000);
});
