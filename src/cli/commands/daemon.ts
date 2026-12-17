import * as path from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import {
	type BackendEnv,
	daemonBackend,
	daemonSummary,
	formatDaemonSummary,
} from "../../core/daemon/summary.js";
import { type TickResult, tick } from "../../core/daemon/tick.js";
import { performUpdate } from "../../core/updater.js";
import { getSyncRepoDir } from "../../platform/paths.js";

export interface DaemonTickOptions {
	repoPath?: string;
	claudeDir?: string;
	update?: boolean;
	lockTimeoutMs?: number;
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
			return `blocked: ${result.findings.length} secret finding(s); nothing was pushed\n${result.findings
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

function platformUnsupported(platform: string): void {
	console.log(pc.yellow(`unsupported: daemon scheduling is not available on ${platform}`));
	process.exitCode = 0;
}

/** Installs the platform scheduler. win32 and others print `unsupported` and exit 0. */
export async function handleDaemonInstall(options: DaemonInstallOptions = {}): Promise<void> {
	const backend = daemonBackend(options);
	if (!backend) return platformUnsupported(options.platform ?? process.platform);
	try {
		const intervalSec =
			options.interval === undefined ? undefined : Number.parseInt(String(options.interval), 10);
		if (intervalSec !== undefined && (!Number.isInteger(intervalSec) || intervalSec < 1)) {
			throw new Error(`--interval must be a positive number of seconds: ${options.interval}`);
		}
		const cli = options.cli ?? process.argv[1];
		if (!cli) throw new Error("cannot determine the ai-sync CLI path");
		await backend.install({
			node: options.node ?? process.execPath,
			cli: path.resolve(cli),
			intervalSec,
		});
		console.log(pc.green(`daemon installed via ${backend.name}`));
		for (const w of (await backend.status()).warnings) console.log(pc.yellow(`warning: ${w}`));
	} catch (error) {
		console.error(
			pc.red(`daemon install failed: ${error instanceof Error ? error.message : error}`),
		);
		process.exitCode = 1;
	}
}

export async function handleDaemonUninstall(options: BackendEnv = {}): Promise<void> {
	const backend = daemonBackend(options);
	if (!backend) return platformUnsupported(options.platform ?? process.platform);
	try {
		await backend.uninstall();
		console.log(pc.green(`daemon uninstalled via ${backend.name}`));
	} catch (error) {
		console.error(
			pc.red(`daemon uninstall failed: ${error instanceof Error ? error.message : error}`),
		);
		process.exitCode = 1;
	}
}

export async function handleDaemonStatus(
	options: BackendEnv & { json?: boolean; stateDir?: string } = {},
) {
	const summary = await daemonSummary(options);
	if (options.json) console.log(JSON.stringify(summary, null, 2));
	else for (const l of formatDaemonSummary(summary)) console.log(l);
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
		.action(async (opts: { json: boolean }) => {
			await handleDaemonStatus({ json: opts.json });
		});
}
