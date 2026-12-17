import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import pc from "picocolors";
import { startupUpdateCheck } from "../core/updater.js";
import { registerBootstrapCommand } from "./commands/bootstrap.js";
import { registerDaemonCommand } from "./commands/daemon.js";
import { registerEnvCommand } from "./commands/env.js";
import { registerFabricCommand } from "./commands/fabric.js";
import { registerFragmentCommand } from "./commands/fragment.js";
import { registerHookCommand } from "./commands/hook.js";
import { registerInitCommand } from "./commands/init.js";
import { registerInstallSkillsCommand } from "./commands/install-skills.js";
import { registerLinkCommand } from "./commands/link.js";
import { registerMigrateCommand } from "./commands/migrate.js";
import { registerPolicyCommand } from "./commands/policy.js";
import { registerPullCommand } from "./commands/pull.js";
import { registerPushCommand } from "./commands/push.js";
import { registerResolveCommand } from "./commands/resolve.js";
import { registerSecretsCommand } from "./commands/secrets.js";
import { registerStatusCommand } from "./commands/status.js";
import { registerUpdateCommand } from "./commands/update.js";
import { registerVerifyCommand } from "./commands/verify.js";

/** Read version from package.json so it stays in sync automatically. */
function getVersion(): string {
	const thisFile = fileURLToPath(import.meta.url);
	let dir = path.dirname(thisFile);
	for (let i = 0; i < 5; i++) {
		const pkgPath = path.join(dir, "package.json");
		if (fs.existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
				if (pkg.version) return pkg.version;
			} catch {
				// keep searching
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return "0.0.0";
}

const program = new Command();

program
	.name("ai-sync")
	.description(
		"Git-backed sync for AI tool configuration — keep your Claude Code and OpenCode config identical across machines.\n\n" +
			"Quick start:\n" +
			"  ai-sync init                  Create a sync repo from your local config\n" +
			"  ai-sync push                  Push local changes to the remote\n" +
			"  ai-sync pull                  Pull remote changes to local\n" +
			"  ai-sync status                Show what's changed\n" +
			"  ai-sync bootstrap <repo-url>  Set up a new machine from an existing repo\n" +
			"  ai-sync update                Check for and apply tool updates\n" +
			"  ai-sync install-skills        Install /sync and other slash commands\n" +
			"  ai-sync env list|enable|disable  Manage synced environments\n" +
			"  ai-sync link                  Symlink config to sync repo (single source of truth)\n" +
			"  ai-sync unlink                Revert symlinks back to regular files\n" +
			"  ai-sync migrate               Migrate v1 repo to v2 multi-env format\n" +
			"  ai-sync verify                Check the synced config loads (read-only)\n" +
			"  ai-sync policy import|diff    Import rules into the policy / diff policy vs disk\n\n" +
			"Auto-update: ai-sync checks for updates once every 24 hours.\n" +
			"Disable with --no-update-check.",
	)
	.version(getVersion())
	.option("--no-update-check", "Skip automatic update check on startup");

registerInitCommand(program);
registerPushCommand(program);
registerPullCommand(program);
registerStatusCommand(program);
registerBootstrapCommand(program);
registerUpdateCommand(program);
registerInstallSkillsCommand(program);
registerEnvCommand(program);
registerLinkCommand(program);
registerMigrateCommand(program);
registerFragmentCommand(program);
registerResolveCommand(program);
registerFabricCommand(program);
registerVerifyCommand(program);
registerPolicyCommand(program);
registerHookCommand(program);
registerDaemonCommand(program);
registerSecretsCommand(program);

export { program };

// Only parse when run directly (not imported as a module)
// Check if this file is the entry point
// ponytail: normalize Windows backslashes so the entry-point check works cross-platform
const entry = process.argv[1]?.replace(/\\/g, "/");
const isDirectRun =
	typeof process !== "undefined" &&
	entry &&
	(entry.endsWith("/cli/index.ts") || entry.endsWith("/cli.js") || entry.endsWith("/ai-sync"));

if (isDirectRun) {
	// Run startup update check before parsing commands
	// (unless --no-update-check is present)
	const skipUpdate = process.argv.includes("--no-update-check");
	const isUpdateCommand = process.argv.includes("update");
	// Hooks run on every tool call: no startup update probe (latency).
	const firstCommand = process.argv.slice(2).find((a) => !a.startsWith("-"));
	const isHookCommand = firstCommand === "hook";
	// The daemon updates only on request (`daemon tick --update`), never as a startup side effect.
	const isDaemonCommand = firstCommand === "daemon";

	if (!skipUpdate && !isUpdateCommand && !isHookCommand && !isDaemonCommand) {
		startupUpdateCheck().then((res) => {
			if (res) console.log(pc.cyan(res.notice));
			if (res?.warning) console.log(pc.yellow(res.warning));
			program.parseAsync();
		});
	} else {
		program.parseAsync();
	}
}
