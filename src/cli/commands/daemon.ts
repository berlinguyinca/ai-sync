import * as fs from "node:fs";
import * as path from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { rotateLogs } from "../../core/daemon/launchd.js";
import {
	type BackendEnv,
	consoleIo,
	daemonBackend,
	daemonHealthy,
	daemonSummary,
	formatDaemonSummary,
	type Io,
} from "../../core/daemon/summary.js";
import { type TickResult, tick } from "../../core/daemon/tick.js";
import { performUpdate } from "../../core/updater.js";
import { getStateDir, getSyncRepoDir } from "../../platform/paths.js";

export interface DaemonTickOptions {
	repoPath?: string;
	claudeDir?: string;
	update?: boolean;
	lockTimeoutMs?: number;
	/** Log directory to rotate before the tick (default: state dir `logs`). */
	logDir?: string;
}

/** Exit code per result: a busy tick is a normal skip (0); failures, conflicts and blocks are 1. */
export function tickExitCode(result: TickResult): 0 | 1 {
	return result.kind === "error" || result.kind === "conflict" || result.kind === "blocked" ? 1 : 0;
}

export function describeTick(result: TickResult): string {
	switch (result.kind) {
		case "idle":
			return "idle: nothing to do";
		case "busy":
			return "skipped: busy (another ai-sync process holds the sync lock)";
		case "pulled":
			return `pulled: now at ${result.head.slice(0, 12)}`;
		case "pushed":
			return `pushed: ${result.files} file(s)`;
		case "conflict":
			return `conflict: ${result.files.join(", ") || "see conflict.json"}${result.recorded ? ` (recorded in ${result.recorded})` : ""}`;
		case "blocked":
			return `blocked: ${result.findings.length} secret finding(s); nothing containing them was pushed (environments without findings keep syncing)\n${result.findings
				.map((f) => `  ${f.path}:${f.line} ${f.ruleId}`)
				.join("\n")}`;
		case "error":
			return `error: ${result.message}`;
	}
}

/** Runs one tick (and, with --update, the safe updater first); sets the process exit code. */
export async function handleDaemonTick(options: DaemonTickOptions): Promise<TickResult> {
	if (options.update) {
		try {
			console.log(pc.dim((await performUpdate()).message));
		} catch (error) {
			// An update problem must not stop sync: the updater records its own failure state.
			console.warn(pc.yellow(`update skipped: ${error instanceof Error ? error.message : error}`));
		}
	}
	try {
		await rotateLogs(options.logDir ?? path.join(getStateDir(), "logs"));
	} catch (error) {
		// Rotation trouble must never stop sync.
		console.warn(
			pc.yellow(`log rotation skipped: ${error instanceof Error ? error.message : error}`),
		);
	}
	const result = await tick({
		repoDir: options.repoPath ?? getSyncRepoDir(),
		claudeDir: options.claudeDir,
		lockTimeoutMs: options.lockTimeoutMs,
	});
	const code = tickExitCode(result);
	const line = describeTick(result);
	if (code === 0) console.log(result.kind === "busy" ? pc.yellow(line) : pc.green(line));
	else console.error(pc.red(line));
	process.exitCode = code;
	return result;
}

export interface DaemonInstallOptions extends BackendEnv {
	interval?: string | number;
	/** Absolute path to the CLI entry (default: the running one). */
	cli?: string;
	node?: string;
}

function platformUnsupported(platform: string, io: Io): void {
	io.log(pc.yellow(`unsupported: daemon scheduling is not available on ${platform}`));
	process.exitCode = 0;
}

/** Installs the platform scheduler. win32 and others print `unsupported` and exit 0. */
export async function handleDaemonInstall(options: DaemonInstallOptions = {}): Promise<void> {
	const io = options.io ?? consoleIo;
	const backend = daemonBackend(options);
	if (!backend) return platformUnsupported(options.platform ?? process.platform, io);
	try {
		let intervalSec: number | undefined;
		if (options.interval !== undefined) {
			const raw = String(options.interval);
			intervalSec = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
			if (!Number.isSafeInteger(intervalSec) || intervalSec < 1) {
				throw new Error(`--interval must be a positive whole number of seconds: ${raw}`);
			}
		}
		const entry = options.cli ?? process.argv[1];
		if (!entry) throw new Error("cannot determine the ai-sync CLI path");
		const cli = fs.realpathSync(path.resolve(entry));
		if (cli.includes("/_npx/")) {
			io.log(
				pc.yellow(`warning: ${cli} is an ephemeral npx cache path; install ai-sync globally first`),
			);
		}
		await backend.install({ node: options.node ?? process.execPath, cli, intervalSec });
		io.log(pc.green(`daemon installed via ${backend.name}`));
		for (const w of (await backend.status()).warnings) io.log(pc.yellow(`warning: ${w}`));
	} catch (error) {
		io.error(pc.red(`daemon install failed: ${error instanceof Error ? error.message : error}`));
		process.exitCode = 1;
	}
}

export async function handleDaemonUninstall(options: BackendEnv = {}): Promise<void> {
	const io = options.io ?? consoleIo;
	const backend = daemonBackend(options);
	if (!backend) return platformUnsupported(options.platform ?? process.platform, io);
	try {
		await backend.uninstall();
		io.log(pc.green(`daemon uninstalled via ${backend.name}`));
	} catch (error) {
		io.error(pc.red(`daemon uninstall failed: ${error instanceof Error ? error.message : error}`));
		process.exitCode = 1;
	}
}

export async function handleDaemonStatus(
	options: BackendEnv & { json?: boolean; stateDir?: string; check?: boolean } = {},
) {
	const io = options.io ?? consoleIo;
	const summary = await daemonSummary(options);
	if (options.json) io.log(JSON.stringify(summary, null, 2));
	else for (const l of formatDaemonSummary(summary)) io.log(l);
	if (options.check && !daemonHealthy(summary)) process.exitCode = 1;
	return summary;
}

export function registerDaemonCommand(program: Command): void {
	const daemon = program.command("daemon").description("Background sync iterations");
	daemon
		.command("tick")
		.description("Run one sync iteration: ls-remote, pull/apply on change, ingest and push")
		.option("--repo-path <path>", "Custom sync repo path", getSyncRepoDir())
		.option("--update", "Run the safe updater before the tick", false)
		.action(async (opts: { repoPath?: string; update: boolean }) => {
			await handleDaemonTick(opts);
		});
	daemon
		.command("install")
		.description("Install the background scheduler (launchd on macOS, systemd user timer on Linux)")
		.option("--interval <sec>", "Seconds between ticks", "300")
		.action(async (opts: { interval: string }) => {
			await handleDaemonInstall({ interval: opts.interval });
		});
	daemon
		.command("uninstall")
		.description("Remove the background scheduler")
		.action(async () => {
			await handleDaemonUninstall();
		});
	daemon
		.command("status")
		.description("Show whether the daemon is installed, the last tick and any recorded conflict")
		.option("--json", "Machine-readable output", false)
		.option("--check", "Exit 1 when the daemon is not installed or the last tick failed", false)
		.action(async (opts: { json: boolean; check: boolean }) => {
			await handleDaemonStatus({ json: opts.json, check: opts.check });
		});
}
