import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { ensureStateDir } from "../platform/paths.js";

const execFileAsync = promisify(execFile);

const CLONE_TIMEOUT_MS = 120_000;
const INSTALL_TIMEOUT_MS = 300_000;
const BUILD_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 600_000;
const MAX_DETAIL_CHARS = 2000;
const SHA_PATTERN = /^[0-9a-f]{7,64}$/;

export type StageStep = "clone" | "install" | "build" | "test";
export type FailureStep = StageStep | "fetch" | "swap";

export type StageOutcome =
	| { ok: true; dir: string; sha: string }
	| { ok: false; step: StageStep; detail: string };

export interface UpdateFailure {
	step: FailureStep;
	detail: string;
	sha?: string;
	at: string;
}

export function stagingDirFor(installDir: string, sha: string): string {
	return `${installDir}.staging-${sha}`;
}

export function prevDirFor(installDir: string): string {
	return `${installDir}.prev`;
}

async function run(cwd: string, cmd: string, args: string[], timeout: number): Promise<void> {
	await execFileAsync(cmd, args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024 });
}

function describeError(err: unknown): string {
	const e = err as { stderr?: string; stdout?: string; message?: string };
	const text = [e.stderr, e.stdout, e.message].find((s) => s && s.trim().length > 0) ?? String(err);
	return text.trim().slice(-MAX_DETAIL_CHARS);
}

async function originUrl(installDir: string): Promise<string> {
	const { stdout } = await execFileAsync("git", ["remote", "get-url", "origin"], {
		cwd: installDir,
	});
	return stdout.trim();
}

async function fetchCommit(dir: string, url: string, sha: string): Promise<void> {
	await run(dir, "git", ["init", "--quiet"], CLONE_TIMEOUT_MS);
	await run(dir, "git", ["remote", "add", "origin", url], CLONE_TIMEOUT_MS);
	await run(dir, "git", ["fetch", "--quiet", "--depth", "1", "origin", sha], CLONE_TIMEOUT_MS);
	await run(dir, "git", ["checkout", "--quiet", "--detach", "FETCH_HEAD"], CLONE_TIMEOUT_MS);
}

/** Runs one stage step; returns a failed outcome instead of throwing. */
async function attempt(
	step: StageStep,
	action: () => Promise<void>,
): Promise<{ ok: false; step: StageStep; detail: string } | null> {
	try {
		await action();
		return null;
	} catch (err) {
		return { ok: false, step, detail: describeError(err) };
	}
}

/**
 * Builds and tests `sha` of the install's origin in `<installDir>.staging-<sha>`.
 * The install dir is never touched. On any failure the staging dir is removed.
 */
export async function stageCandidate(installDir: string, sha: string): Promise<StageOutcome> {
	if (!SHA_PATTERN.test(sha)) {
		return { ok: false, step: "clone", detail: `invalid commit id: ${sha}` };
	}
	const dir = stagingDirFor(installDir, sha);
	fs.rmSync(dir, { recursive: true, force: true });

	const steps: [StageStep, () => Promise<void>][] = [
		[
			"clone",
			async () => {
				const url = await originUrl(installDir);
				fs.mkdirSync(dir, { recursive: true });
				await fetchCommit(dir, url, sha);
			},
		],
		["install", () => run(dir, "npm", ["ci", "--no-fund", "--no-audit"], INSTALL_TIMEOUT_MS)],
		["build", () => run(dir, "npm", ["run", "build", "--silent"], BUILD_TIMEOUT_MS)],
		["test", () => run(dir, "npm", ["test", "--silent"], TEST_TIMEOUT_MS)],
	];

	for (const [step, action] of steps) {
		const failure = await attempt(step, action);
		if (failure) {
			fs.rmSync(dir, { recursive: true, force: true });
			return failure;
		}
	}
	return { ok: true, dir, sha };
}

/**
 * Swaps `stagedDir` into `installDir`, keeping the old install at `<installDir>.prev`.
 * If the second rename fails the original install is restored and the error rethrown.
 */
export async function swapInstall(installDir: string, stagedDir: string): Promise<void> {
	const prev = prevDirFor(installDir);
	fs.rmSync(prev, { recursive: true, force: true });
	fs.renameSync(installDir, prev);
	try {
		fs.renameSync(stagedDir, installDir);
	} catch (err) {
		fs.renameSync(prev, installDir);
		throw err;
	}
}

export function failureFilePath(): string {
	return path.join(ensureStateDir(), "update-failure.json");
}

/** Records why an update failed; best effort, never throws. */
export function writeFailure(step: FailureStep, detail: string, sha?: string): void {
	const record: UpdateFailure = {
		step,
		detail: detail.slice(-MAX_DETAIL_CHARS),
		...(sha ? { sha } : {}),
		at: new Date().toISOString(),
	};
	try {
		fs.writeFileSync(failureFilePath(), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
	} catch {
		// the state dir is unwritable; the update outcome itself still reports the failure
	}
}

/** Removes a stale failure record after a successful update. */
export function clearFailure(): void {
	fs.rmSync(failureFilePath(), { force: true });
}
