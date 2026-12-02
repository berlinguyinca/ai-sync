import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import lockfile from "proper-lockfile";
import { ensureStateDir, getStateDir } from "../platform/paths.js";

/** A lock older than this without a heartbeat is considered abandoned. */
const STALE_MS = 120_000;
/** Heartbeat interval that keeps a live holder's lock fresh. */
const UPDATE_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const POLL_MS = 100;

/** Thrown when the sync lock could not be acquired before the timeout. */
export class LockBusyError extends Error {
	readonly holderPid?: number;

	constructor(holderPid?: number) {
		super(
			holderPid === undefined
				? "Another ai-sync process holds the sync lock"
				: `Another ai-sync process (pid ${holderPid}) holds the sync lock`,
		);
		this.name = "LockBusyError";
		this.holderPid = holderPid;
	}
}

export interface SyncLockOptions {
	/** Maximum time to wait for the lock before throwing LockBusyError. */
	timeoutMs?: number;
	/** Heartbeat interval (proper-lockfile clamps it to 1s..STALE_MS/2). */
	updateMs?: number;
}

/** Path of the lock. Machine-local state dir: never inside the synced repo. */
export function getLockPath(): string {
	return path.join(getStateDir(), "sync.lock");
}

function pidPath(lockPath: string): string {
	return `${lockPath}.pid`;
}

function readHolderPid(lockPath: string): number | undefined {
	try {
		const pid = Number.parseInt(fs.readFileSync(pidPath(lockPath), "utf-8").trim(), 10);
		return Number.isInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/** Writes the holder pid atomically (temp file + rename) so readers never see a partial file. */
function writeHolderPid(lockPath: string): void {
	const tmp = `${pidPath(lockPath)}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, String(process.pid));
	fs.renameSync(tmp, pidPath(lockPath));
}

function isProcessDead(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (err) {
		return (err as { code?: string }).code === "ESRCH";
	}
}

/**
 * If the recorded holder is dead (e.g. SIGKILLed), removes its lock so the
 * caller can retry immediately. Claiming the pid file by rename lets exactly
 * one racing taker proceed to remove the lock directory.
 */
function reapDeadHolder(lockPath: string): boolean {
	const pid = readHolderPid(lockPath);
	if (pid === undefined || !isProcessDead(pid)) return false;
	const claimed = `${pidPath(lockPath)}.reap.${process.pid}`;
	try {
		fs.renameSync(pidPath(lockPath), claimed);
	} catch {
		return false;
	}
	fs.rmSync(claimed, { force: true });
	fs.rmSync(lockPath, { recursive: true, force: true });
	return true;
}

function isLocked(err: unknown): boolean {
	return (err as { code?: string }).code === "ELOCKED";
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Lock paths held by the current async call chain (re-entrancy). */
const heldPaths = new AsyncLocalStorage<ReadonlySet<string>>();
/** In-process queue so concurrent callers do not poll against ourselves. */
const queues = new Map<string, Promise<void>>();

interface Held {
	release: () => Promise<void>;
	compromised: () => boolean;
}

async function acquire(lockPath: string, deadline: number, updateMs: number): Promise<Held> {
	let compromised = false;
	for (;;) {
		try {
			const release = await lockfile.lock(lockPath, {
				stale: STALE_MS,
				update: updateMs,
				realpath: false,
				lockfilePath: lockPath,
				retries: 0,
				// Heartbeat failure or lost lock must not crash the process.
				onCompromised: (err) => {
					compromised = true;
					console.warn(`ai-sync: sync lock was compromised: ${err.message}`);
				},
			});
			return { release, compromised: () => compromised };
		} catch (err) {
			if (!isLocked(err)) throw err;
			if (reapDeadHolder(lockPath)) continue;
			if (Date.now() >= deadline) throw new LockBusyError(readHolderPid(lockPath));
			await sleep(POLL_MS);
		}
	}
}

/** Removes our pid file, and the lock dir after a lost lock, only if they are still ours. */
async function releaseHeld(lockPath: string, held: Held): Promise<void> {
	const ours = readHolderPid(lockPath) === process.pid;
	if (ours) fs.rmSync(pidPath(lockPath), { force: true });
	try {
		await held.release();
	} catch (err) {
		const erelease = (err as { code?: string }).code === "ERELEASED";
		if (erelease && ours && held.compromised()) {
			fs.rmSync(lockPath, { recursive: true, force: true });
		}
	}
}

async function runLocked<T>(
	lockPath: string,
	deadline: number,
	updateMs: number,
	fn: () => Promise<T>,
): Promise<T> {
	const held = await acquire(lockPath, deadline, updateMs);
	try {
		writeHolderPid(lockPath);
		const paths = new Set(heldPaths.getStore() ?? []).add(lockPath);
		return await heldPaths.run(paths, fn);
	} finally {
		await releaseHeld(lockPath, held);
	}
}

/** Resolves when `previous` settles; rejects with LockBusyError at `deadline`. */
async function waitForQueue(previous: Promise<void>, deadline: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const expiry = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new LockBusyError(process.pid)),
			Math.max(0, deadline - Date.now()),
		);
	});
	try {
		await Promise.race([previous, expiry]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Runs `fn` while holding the cross-process sync lock. Re-entrant within one
 * async call chain; concurrent callers in one process are serialized.
 * Throws LockBusyError (with the holder pid when known) after `timeoutMs`.
 *
 * `_syncRepoDir` is accepted for call-site symmetry; the lock lives in the
 * machine-local state dir so it can never be synced or committed.
 */
export async function withSyncLock<T>(
	_syncRepoDir: string,
	fn: () => Promise<T>,
	opts: SyncLockOptions = {},
): Promise<T> {
	const lockPath = getLockPath();
	if (heldPaths.getStore()?.has(lockPath)) return fn();

	ensureStateDir();
	const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	const previous = queues.get(lockPath) ?? Promise.resolve();
	let done!: () => void;
	const mine = new Promise<void>((resolve) => {
		done = resolve;
	});
	const tail = previous.then(() => mine);
	queues.set(lockPath, tail);
	try {
		await waitForQueue(previous, deadline);
		return await runLocked(lockPath, deadline, opts.updateMs ?? UPDATE_MS, fn);
	} finally {
		done();
		if (queues.get(lockPath) === tail) queues.delete(lockPath);
	}
}
