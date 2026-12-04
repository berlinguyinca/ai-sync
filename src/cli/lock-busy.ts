import pc from "picocolors";
import type { LockBusyError } from "../core/lock.js";

/** Exit code for a command that could not take the sync lock (EX_TEMPFAIL). */
export const EXIT_LOCK_BUSY = 75;

/** Prints the yellow "lock busy" notice and sets the exit code. Nothing was changed. */
export function reportLockBusy(error: LockBusyError, command: string): void {
	console.warn(pc.yellow(`${command}: ${error.message}; nothing was changed. Try again shortly.`));
	process.exitCode = EXIT_LOCK_BUSY;
}
