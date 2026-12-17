import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

/** Machine-local record of the last printed report set: a sha256 only, never line text. */
interface ReportedState {
	sha256: string;
}

const hashLines = (lines: string[]): string =>
	createHash("sha256").update(JSON.stringify(lines)).digest("hex");

async function readStored(stateFile: string): Promise<string | null> {
	let raw: string;
	try {
		raw = await fs.readFile(stateFile, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	try {
		const parsed = JSON.parse(raw) as Partial<ReportedState>;
		return typeof parsed.sha256 === "string" ? parsed.sha256 : null;
	} catch {
		return null; // unreadable state only means the lines print once more
	}
}

async function writeStored(stateFile: string, sha256: string): Promise<void> {
	await fs.mkdir(path.dirname(stateFile), { recursive: true, mode: 0o700 });
	const tmp = `${stateFile}.${process.pid}.tmp`;
	const body: ReportedState = { sha256 };
	await fs.writeFile(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
	await fs.rename(tmp, stateFile);
}

/**
 * True when `lines` differ from the set printed last time (and are not empty); records the new
 * set. An empty set is stored too, so a line that reappears after being resolved prints again.
 */
export async function shouldReport(stateFile: string, lines: string[]): Promise<boolean> {
	const next = hashLines(lines);
	const stored = await readStored(stateFile);
	if (stored === next) return false;
	if (stored === null && lines.length === 0) return false;
	await writeStored(stateFile, next);
	return lines.length > 0;
}
