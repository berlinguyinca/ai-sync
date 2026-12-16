import type { Command } from "commander";
import pc from "picocolors";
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
}
