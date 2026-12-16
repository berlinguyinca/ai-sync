import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handlePull } from "../../src/cli/commands/pull.js";
import { handlePush } from "../../src/cli/commands/push.js";
import {
	handleResolveAccept,
	handleResolveList,
	handleResolveReject,
} from "../../src/cli/commands/resolve.js";
import { handleStatus } from "../../src/cli/commands/status.js";
import { buildLockBundle, spawnHolder, waitForHeld } from "../fixtures/lock-takeover.js";
import { createSyncFixture, type SyncFixture } from "../helpers/git-fixture.js";

const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-lockint-bundle-"));
const lockBundle = path.join(bundleDir, "lock.cjs");

beforeAll(async () => {
	await buildLockBundle(lockBundle);
});

afterAll(() => {
	fs.rmSync(bundleDir, { recursive: true, force: true });
});

describe("mutating commands hold the sync lock", () => {
	let fx: SyncFixture;
	let holder: ChildProcess;
	let warn: ReturnType<typeof vi.spyOn>;
	let prevExit: typeof process.exitCode;

	beforeEach(async () => {
		prevExit = process.exitCode;
		process.exitCode = undefined;
		fx = await createSyncFixture({ envs: ["claude"] });
		warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		holder = spawnHolder(lockBundle, fx.repoDir, 60_000);
		await waitForHeld(holder);
	});

	afterEach(async () => {
		const closed = new Promise<void>((r) => holder.on("close", () => r()));
		holder.kill("SIGKILL");
		await closed;
		warn.mockRestore();
		process.exitCode = prevExit;
		await fx.cleanup();
	});

	const common = () => ({
		repoPath: fx.repoDir,
		claudeDir: path.join(fx.home, ".claude"),
		lockTimeoutMs: 300,
	});

	it("handlePush exits 75 with a yellow message and does not run", async () => {
		const result = await handlePush(common());
		expect(process.exitCode).toBe(75);
		expect(result.lockBusy).toBe(true);
		expect(result.pushed).toBe(false);
		expect(warn).toHaveBeenCalledOnce();
	});

	it("handlePull exits 75 and does not run", async () => {
		const result = await handlePull(common());
		expect(process.exitCode).toBe(75);
		expect(result.lockBusy).toBe(true);
		expect(result.filesApplied).toBe(0);
	});

	it("resolve accept and reject exit 75", async () => {
		await handleResolveAccept("x", { repoPath: fx.repoDir, lockTimeoutMs: 300 });
		expect(process.exitCode).toBe(75);
		process.exitCode = undefined;
		await handleResolveReject(undefined, { repoPath: fx.repoDir, all: true, lockTimeoutMs: 300 });
		expect(process.exitCode).toBe(75);
	});

	it("status and resolve list stay lock-free and exit 0", async () => {
		await handleStatus({ repoPath: fx.repoDir, claudeDir: path.join(fx.home, ".claude") });
		await handleResolveList({ repoPath: fx.repoDir });
		expect(process.exitCode).toBeUndefined();
	});
});

describe("commands run normally when the lock is free", () => {
	it("handlePush acquires and releases the lock", async () => {
		const fx = await createSyncFixture({ envs: ["claude"] });
		try {
			const result = await handlePush({
				repoPath: fx.repoDir,
				claudeDir: path.join(fx.home, ".claude"),
				lockTimeoutMs: 300,
			});
			expect(result.lockBusy).toBeUndefined();
			expect(process.exitCode).not.toBe(75);
			const again = await handlePull({
				repoPath: fx.repoDir,
				claudeDir: path.join(fx.home, ".claude"),
				lockTimeoutMs: 300,
			});
			expect(again.lockBusy).toBeUndefined();
		} finally {
			process.exitCode = undefined;
			await fx.cleanup();
		}
	});
});
