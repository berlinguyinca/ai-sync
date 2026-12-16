# Stability

## Sync lock (`withSyncLock`)

`withSyncLock(syncRepoDir, fn, { timeoutMs?, updateMs? })` in `src/core/lock.ts` runs `fn`
while holding a cross-process lock at `<state dir>/sync.lock` (machine-local, never synced).

- Re-entrant within one async call chain; concurrent callers in one process are serialized.
- Default wait is 30 s. On timeout it throws `LockBusyError`; `holderPid` names the holder
  when known. CLI commands map this to exit code 75; the daemon reports the tick as `busy`.
  `push`, `pull`, `resolve accept` and `resolve reject` hold the lock for the whole action; `status`, `verify` (without `--fix-backups`) and `resolve list|diff` stay lock-free.
- A live holder heartbeats every 10 s. proper-lockfile takes over a lock with no heartbeat
  for 120 s.

### Crash recovery

If the holder was SIGKILLed, a waiter reaps the lock early instead of waiting out the 120 s,
but only when all of these hold:

- the `sync.lock.pid` record is bound to this exact lock dir (inode and birthtime),
- the record names a dead pid recorded on this host,
- the lock dir was last touched less than 105 s ago (120 s stale window minus a 15 s margin),
- the pid file is claimed by rename and the identity is re-verified before removal.

Anything doubtful means "do nothing and wait for the stale window".

### Limits

- **Birthtime required.** Filesystems that report no birthtime (some NFS/FUSE/overlay/old
  tmpfs) give no provable identity. Such locks are never reaped early and a compromised
  holder never removes the lock dir; recovery falls back to the 120 s stale window.
- **Same host only.** Reaping is skipped when the recorded hostname differs from ours.
- **Unsupported:** containers that share a hostname but have separate pid namespaces and
  share one state dir. A pid from another namespace can look dead or alive incorrectly.
