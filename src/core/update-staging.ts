import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { sanitizedGitEnv } from "../git/client.js";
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

const IS_WINDOWS = process.platform === "win32";

async function run(cwd: string, cmd: string, args: string[], timeout: number): Promise<void> {
	const isNpm = cmd === "npm";
	await execFileAsync(isNpm && IS_WINDOWS ? "npm.cmd" : cmd, args, {
		cwd,
		// Intentionally also applied to npm children: no install step needs ambient GIT_* overrides.
		env: sanitizedGitEnv(),
		timeout,
		maxBuffer: 16 * 1024 * 1024,
		shell: isNpm && IS_WINDOWS,
	});
}

function sweepStaleStaging(installDir: string): void {
	const parent = path.dirname(installDir);
	const prefix = `${path.basename(installDir)}.staging-`;
	for (const name of fs.readdirSync(parent)) {
		if (name.startsWith(prefix))
			fs.rmSync(path.join(parent, name), { recursive: true, force: true });
	}
}

function describeError(err: unknown): string {
	const e = err as { stderr?: string; stdout?: string; message?: string };
	const text = [e.stderr, e.stdout, e.message].find((s) => s && s.trim().length > 0) ?? String(err);
	return text.trim().slice(-MAX_DETAIL_CHARS);
}

async function originUrl(installDir: string): Promise<string> {
	const { stdout } = await execFileAsync("git", ["remote", "get-url", "origin"], {
		cwd: installDir,
		env: sanitizedGitEnv(),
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

	const steps: [StageStep, () => Promise<void>][] = [
		[
			"clone",
			async () => {
				sweepStaleStaging(installDir);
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

/** Machine-local files that may be git-ignored but must survive an update. */
const CARRY_ALLOWLIST = [".environments.json", ".last-update-check"];
const CARRY_SKIP_PREFIXES = ["node_modules/", "dist/"];

/** Copies untracked and allowlisted machine-local state from the old install into the staged dir. */
async function carryLocalState(installDir: string, stagedDir: string): Promise<void> {
	const { stdout } = await execFileAsync(
		"git",
		["ls-files", "--others", "--exclude-standard", "-z"],
		{ cwd: installDir, env: sanitizedGitEnv(), maxBuffer: 64 * 1024 * 1024 },
	);
	const untracked = stdout
		.split("\0")
		.filter((f) => f && !CARRY_SKIP_PREFIXES.some((p) => f.startsWith(p)));
	for (const rel of [...untracked, ...CARRY_ALLOWLIST]) {
		const from = path.join(installDir, rel);
		const to = path.join(stagedDir, rel);
		if (!fs.existsSync(from)) continue;
		if (untracked.includes(rel) && fs.existsSync(to)) continue;
		fs.mkdirSync(path.dirname(to), { recursive: true });
		fs.cpSync(from, to, { recursive: true });
	}
}

export interface SwapOptions {
	/** Runs between the backup rename and the install rename (fault-injection point). */
	afterBackup?: () => void;
}

/**
 * Swaps `stagedDir` into `installDir`, keeping the old install at `<installDir>.prev`.
 * Machine-local state is copied across first. If the install rename fails the original is
 * restored; if that also fails the error names the manual restore command.
 */
export async function swapInstall(
	installDir: string,
	stagedDir: string,
	opts: SwapOptions = {},
): Promise<void> {
	await carryLocalState(installDir, stagedDir);
	const prev = prevDirFor(installDir);
	fs.rmSync(prev, { recursive: true, force: true });
	fs.renameSync(installDir, prev);
	try {
		opts.afterBackup?.();
		fs.renameSync(stagedDir, installDir);
	} catch (err) {
		try {
			fs.renameSync(prev, installDir);
		} catch (rollbackErr) {
			const detail = `swap failed and rollback failed; restore manually with: mv ${prev} ${installDir} (${String(rollbackErr)})`;
			writeFailure("swap", detail);
			throw new Error(detail);
		}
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
	try {
		fs.rmSync(failureFilePath(), { force: true });
	} catch {
		// best effort; a stale record is only informational
	}
}

/** Reads the last failure record, or null when absent or unreadable. */
export function readFailure(): UpdateFailure | null {
	try {
		return JSON.parse(fs.readFileSync(failureFilePath(), "utf-8")) as UpdateFailure;
	} catch {
		return null;
	}
}
