/**
 * Thrown when sync cannot proceed safely (unreadable file, unexpected I/O failure).
 * Messages name paths only, never file contents; the original error is on `cause`.
 */
export class SyncError extends Error {
	override name = "SyncError";
}

/** Short, content-free description of an fs error (its errno code). */
export function errCode(err: unknown): string {
	return (err as NodeJS.ErrnoException).code ?? "unknown error";
}
