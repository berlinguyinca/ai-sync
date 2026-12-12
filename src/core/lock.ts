import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import lockfile from "proper-lockfile";
import { ensureStateDir, getStateDir } from "../platform/paths.js";

/** A lock older than this without a heartbeat is considered abandoned. */
const STALE_MS = 120_000;
/** Heartbeat interval that keeps a live holder's lock fresh. */
const UPDATE_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * A dead holder's lock dir is only reaped while younger than this. It must stay strictly
 * below STALE_MS (proper-lockfile's own takeover threshold) with a safety margin, yet cover
 * the whole window in which a caller can arrive before that takeover kicks in.
 */
const REAP_MAX_AGE_MS = STALE_MS - 15_000;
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

/**
 * Identity of one lock-dir instance; stable across heartbeat utimes, new for every mkdir.
 * Heartbeats only move mtime forward. On APFS/BSD a utimes to an mtime earlier than the
 * birthtime also rewrites the birthtime; the dir then reads as a different instance, so it is
 * neither reaped nor removed and recovery falls back to the STALE_MS takeover (safe side).
 */
interface LockId {
	ino: string;
	birth: string;
}

interface HolderRecord extends Partial<LockId> {
	pid: number;
	host?: string;
}

function statLock(lockPath: string): (LockId & { mtimeMs: number }) | undefined {
	try {
		const st = fs.statSync(lockPath, { bigint: true });
		return { ino: String(st.ino), birth: String(st.birthtimeNs), mtimeMs: Number(st.mtimeMs) };
	} catch {
		return undefined;
	}
}

/** Birthtime 0 / missing means the filesystem has no btime: identity cannot be proven. */
const hasBirth = (id: Partial<LockId>): boolean =>
	id.birth !== undefined && id.birth !== "" && id.birth !== "0";

/**
 * True only when both ids carry an inode AND a real birthtime and both match exactly.
 * Without btime, inodes are reused immediately, so an inode match proves nothing.
 * @internal exported for tests
 */
export const sameId = (a: Partial<LockId>, b: Partial<LockId>): boolean =>
	a.ino !== undefined && a.ino === b.ino && hasBirth(a) && a.birth === b.birth;

function parseRecord(raw: string): HolderRecord | undefined {
	const text = raw.trim();
	try {
		const rec = JSON.parse(text) as HolderRecord;
		return Number.isInteger(rec.pid) && rec.pid > 0 ? rec : undefined;
	} catch {
		const pid = Number.parseInt(text, 10);
		return Number.isInteger(pid) && pid > 0 ? { pid } : undefined;
	}
}

function readRecord(file: string): HolderRecord | undefined {
	try {
		return parseRecord(fs.readFileSync(file, "utf-8"));
	} catch {
		return undefined;
	}
}

function readHolderPid(lockPath: string): number | undefined {
	return readRecord(pidPath(lockPath))?.pid;
}

/**
 * Writes our holder record (pid, host, lock-dir identity) atomically via temp + rename.
 * Called synchronously right after acquire, so a previous holder's record never stays
 * readable next to our lock dir across an await.
 */
function writeHolderPid(lockPath: string, id: LockId | undefined): void {
	const tmp = `${pidPath(lockPath)}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, host: os.hostname(), ...id }));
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
 * Invariant (mutual exclusion): a lock dir is only removed here when ALL hold:
 *  - the pid file is bound to this exact lock-dir instance (ino + birthtime),
 *  - it names a dead pid on this host,
 *  - the dir is younger than REAP_MAX_AGE_MS (STALE_MS minus a margin), so proper-lockfile's
 *    own stale takeover (only after STALE_MS) cannot be replacing it concurrently,
 *  - the identity includes a real birthtime (no btime = no identity = never reap),
 *  - we exclusively claimed the pid file by rename, and after the claim the claimed
 *    record and the dir identity are unchanged.
 * A live holder never has a record naming a dead pid bound to its own dir, and a
 * successor's dir has a different identity. Anything doubtful: do nothing and wait.
 */
function reapDeadHolder(lockPath: string): boolean {
	const before = statLock(lockPath);
	const rec = readRecord(pidPath(lockPath));
	if (!before || !rec || rec.host !== os.hostname() || !sameId(rec, before)) return false;
	if (Date.now() - before.mtimeMs > REAP_MAX_AGE_MS || !isProcessDead(rec.pid)) return false;
	const claimed = `${pidPath(lockPath)}.reap.${process.pid}`;
	try {
		fs.renameSync(pidPath(lockPath), claimed);
	} catch {
		return false;
	}
	const got = readRecord(claimed);
	const after = statLock(lockPath);
	if (!got || got.pid !== rec.pid || !sameId(got, rec)) {
		restoreClaim(claimed, lockPath);
		return false;
	}
	fs.rmSync(claimed, { force: true });
	if (!after || !sameId(after, before)) return false;
	fs.rmSync(lockPath, { recursive: true, force: true });
	return true;
}

/** Puts a wrongly claimed pid file back, unless a newer one has appeared meanwhile. */
function restoreClaim(claimed: string, lockPath: string): void {
	try {
		if (fs.existsSync(pidPath(lockPath))) fs.rmSync(claimed, { force: true });
		else fs.renameSync(claimed, pidPath(lockPath));
	} catch {
		// Best effort: a leftover record is bound to a dir identity and cannot cause a reap.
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

interface Held {
	release: () => Promise<void>;
	compromised: () => boolean;
	id: LockId | undefined;
}

/** Takes the lock dir (throws ELOCKED if busy) and binds our pid file to it, with no await between. */
async function tryLock(lockPath: string, updateMs: number): Promise<Held> {
	let compromised = false;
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
	const id = statLock(lockPath);
	try {
		writeHolderPid(lockPath, id);
	} catch (writeErr) {
		await release().catch(() => undefined);
		throw writeErr;
	}
	return { release, compromised: () => compromised, id };
}

async function acquire(lockPath: string, deadline: number, updateMs: number): Promise<Held> {
	for (;;) {
		try {
			return await tryLock(lockPath, updateMs);
		} catch (err) {
			if (!isLocked(err)) throw err;
			if (reapDeadHolder(lockPath)) continue;
			if (Date.now() >= deadline) throw new LockBusyError(readHolderPid(lockPath));
			await sleep(POLL_MS);
		}
	}
}

/** True when the pid file is the one we wrote (pid and lock-dir inode). */
function pidFileIsOurs(lockPath: string, held: Held): boolean {
	const rec = readRecord(pidPath(lockPath));
	return rec?.pid === process.pid && (held.id === undefined || rec.ino === held.id.ino);
}

/**
 * Releases the lock dir first, then removes our pid file only if it is still ours (a
 * leftover file is bound to a dead dir identity and can never cause a reap). After a
 * lost lock, removes the dir only if it is still the instance we created.
 */
async function releaseHeld(lockPath: string, held: Held): Promise<void> {
	let lost = false;
	try {
		await held.release();
	} catch (err) {
		lost = (err as { code?: string }).code === "ERELEASED" && held.compromised();
	}
	const now = statLock(lockPath);
	// Exact ino + birth match only. If a filesystem rewrites birthtime we leak the dir and
	// recover via the stale window rather than risk removing a successor's lock. Also require
	// the pid file not to name another holder.
	const owner = readHolderPid(lockPath);
	if (
		lost &&
		held.id &&
		now &&
		sameId(now, held.id) &&
		(owner === undefined || owner === process.pid)
	) {
		fs.rmSync(lockPath, { recursive: true, force: true });
	}
	if (pidFileIsOurs(lockPath, held)) fs.rmSync(pidPath(lockPath), { force: true });
}

async function runLocked<T>(
	lockPath: string,
	deadline: number,
	updateMs: number,
	fn: () => Promise<T>,
): Promise<T> {
	const held = await acquire(lockPath, deadline, updateMs);
	try {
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
		return await runLocked(
			lockPath,
			deadline,
			Number.isFinite(opts.updateMs) ? (opts.updateMs as number) : UPDATE_MS,
			fn,
		);
	} finally {
		done();
		if (queues.get(lockPath) === tail) queues.delete(lockPath);
	}
}
