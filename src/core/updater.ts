import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { sanitizedGitEnv } from "../git/client.js";
import { getInstallDir } from "../platform/paths.js";
import {
	clearFailure,
	readFailure,
	stageCandidate,
	swapInstall,
	writeFailure,
} from "./update-staging.js";

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const FETCH_TIMEOUT_MS = 10_000;

function getCheckFile(installDir: string): string {
	return path.join(installDir, ".last-update-check");
}

function shouldCheck(installDir: string): boolean {
	const checkFile = getCheckFile(installDir);
	try {
		const content = fs.readFileSync(checkFile, "utf-8").trim();
		const lastCheck = Number.parseInt(content, 10);
		return Date.now() - lastCheck > CHECK_INTERVAL_MS;
	} catch {
		return true; // no file or parse error → check now
	}
}

function recordCheck(installDir: string): void {
	fs.writeFileSync(getCheckFile(installDir), String(Date.now()));
}

export interface UpdateResult {
	updated: boolean;
	message: string;
	fromRef?: string;
	toRef?: string;
}

function git(installDir: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd: installDir,
		env: sanitizedGitEnv(),
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: FETCH_TIMEOUT_MS,
	}).trim();
}

/** Fetches origin/main and returns the local and remote commit ids; failures are recorded as step "fetch". */
function fetchHeads(installDir: string): { localHead: string; remoteHead: string } {
	try {
		git(installDir, "fetch", "--depth", "1", "origin", "main");
		return {
			localHead: git(installDir, "rev-parse", "HEAD"),
			remoteHead: git(installDir, "rev-parse", "origin/main"),
		};
	} catch (err) {
		writeFailure("fetch", err instanceof Error ? err.message : String(err));
		throw err;
	}
}

/**
 * Stages, tests and atomically swaps in the remote main commit.
 * The running install is left untouched unless every stage step passes.
 */
async function applyUpdate(installDir: string): Promise<UpdateResult> {
	const { localHead, remoteHead } = fetchHeads(installDir);
	if (localHead === remoteHead) {
		clearFailure();
		return { updated: false, message: "Already up to date" };
	}

	const fromRef = localHead.slice(0, 7);
	const toRef = remoteHead.slice(0, 7);

	const stage = await stageCandidate(installDir, remoteHead);
	if (!stage.ok) {
		writeFailure(stage.step, stage.detail, remoteHead);
		return {
			updated: false,
			message: `Update to ${toRef} failed at ${stage.step}; staying on ${fromRef} (see update-failure.json)`,
			fromRef,
			toRef,
		};
	}

	try {
		await swapInstall(installDir, stage.dir);
	} catch (err) {
		writeFailure("swap", err instanceof Error ? err.message : String(err), remoteHead);
		fs.rmSync(stage.dir, { recursive: true, force: true });
		return {
			updated: false,
			message: `Update to ${toRef} failed at swap; staying on ${fromRef} (see update-failure.json)`,
			fromRef,
			toRef,
		};
	}

	recordCheck(installDir);
	clearFailure();
	return { updated: true, message: `Updated ${fromRef} → ${toRef}`, fromRef, toRef };
}

/**
 * Checks for updates and applies them if available.
 * Used by the explicit `ai-sync update` command.
 */
export async function performUpdate(force = false): Promise<UpdateResult> {
	const installDir = getInstallDir();

	if (!force && !shouldCheck(installDir)) {
		return { updated: false, message: "Skipped — checked recently (use --force to override)" };
	}

	recordCheck(installDir);
	return applyUpdate(installDir);
}

export interface StartupNotice {
	notice: string;
	warning?: string;
}

/**
 * Silent startup check: fetches at most once per CHECK_INTERVAL_MS and reports when a newer
 * main exists. It never stages or swaps (that is `ai-sync update`) and never throws.
 */
export async function startupUpdateCheck(): Promise<StartupNotice | null> {
	try {
		const installDir = getInstallDir();
		if (!shouldCheck(installDir)) return null;

		recordCheck(installDir);
		const { localHead, remoteHead } = fetchHeads(installDir);
		if (localHead === remoteHead) return null;

		const short = remoteHead.slice(0, 7);
		const failure = readFailure();
		const failedHere = failure?.sha === remoteHead;
		return {
			notice: `ai-sync: update available (${short}) \u2014 run \`ai-sync update\``,
			...(failedHere
				? { warning: `ai-sync: update ${short} previously failed at ${failure?.step}` }
				: {}),
		};
	} catch {
		return null; // fetch failures are already recorded
	}
}
