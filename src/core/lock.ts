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

function isLocked(err: unknown): boolean {
	return (err as { code?: string }).code === "ELOCKED";
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Lock paths held by the current async call chain (re-entrancy). */
const heldPaths = new AsyncLocalStorage<ReadonlySet<string>>();
/** In-process queue so concurrent callers do not poll against ourselves. */
const queues = new Map<string, Promise<void>>();

async function acquire(lockPath: string, timeoutMs: number): Promise<() => Promise<void>> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			return await lockfile.lock(lockPath, {
				stale: STALE_MS,
				update: UPDATE_MS,
				realpath: false,
				lockfilePath: lockPath,
				retries: 0,
				// Heartbeat failure or lost lock must not crash the process.
				onCompromised: () => {},
			});
		} catch (err) {
			if (!isLocked(err)) throw err;
			if (Date.now() >= deadline) throw new LockBusyError(readHolderPid(lockPath));
			await sleep(POLL_MS);
		}
	}
}

async function runLocked<T>(lockPath: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
	const release = await acquire(lockPath, timeoutMs);
	try {
		fs.writeFileSync(pidPath(lockPath), String(process.pid));
		const held = new Set(heldPaths.getStore() ?? []).add(lockPath);
		return await heldPaths.run(held, fn);
	} finally {
		fs.rmSync(pidPath(lockPath), { force: true });
		await release().catch(() => {});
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
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const previous = queues.get(lockPath) ?? Promise.resolve();
	let done!: () => void;
	const mine = new Promise<void>((resolve) => {
		done = resolve;
	});
	const tail = previous.then(() => mine);
	queues.set(lockPath, tail);
	try {
		await previous;
		return await runLocked(lockPath, timeoutMs, fn);
	} finally {
		done();
		if (queues.get(lockPath) === tail) queues.delete(lockPath);
	}
}
