import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { getHomeDir, getStateDir } from "../../platform/paths.js";

const run = promisify(execFile);

export const DEFAULT_LABEL = "us.ai-sync.daemon";
export const DEFAULT_INTERVAL_SEC = 300;
export const DEFAULT_LOG_MAX_BYTES = 1024 * 1024;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BASE_PATH = ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

export interface LaunchdOptions {
	label?: string;
	/** Absolute path to the node binary (launchd has no login-shell PATH). */
	node: string;
	/** Absolute path to the ai-sync CLI entry (dist/cli.js). */
	cli: string;
	intervalSec?: number;
	/** Absolute log directory (default `getStateDir()/logs`). */
	logDir?: string;
	home?: string;
}

export interface LaunchctlCommand {
	args: string[];
	/** True when a "service not loaded" failure is expected and fine. */
	tolerateNotLoaded: boolean;
}

export interface LaunchdPlan {
	label: string;
	plist: string;
	commands: LaunchctlCommand[];
}

const esc = (s: string): string =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function requireAbsolute(what: string, p: string): void {
	if (!path.isAbsolute(p)) throw new Error(`launchd: ${what} must be an absolute path: ${p}`);
}

function validate(o: LaunchdOptions): { label: string; intervalSec: number; logDir: string } {
	const label = o.label ?? DEFAULT_LABEL;
	if (!LABEL_RE.test(label)) throw new Error(`launchd: invalid label: ${label}`);
	const intervalSec = o.intervalSec ?? DEFAULT_INTERVAL_SEC;
	if (!Number.isInteger(intervalSec) || intervalSec < 1) {
		throw new Error(`launchd: interval must be a positive integer of seconds: ${intervalSec}`);
	}
	const logDir = o.logDir ?? path.join(getStateDir(), "logs");
	requireAbsolute("node", o.node);
	requireAbsolute("cli", o.cli);
	requireAbsolute("logDir", logDir);
	return { label, intervalSec, logDir };
}

/** Pure: the LaunchAgent plist. No secrets, and PATH leads with node's directory. */
export function renderPlist(o: LaunchdOptions): string {
	const { label, intervalSec, logDir } = validate(o);
	const pathEnv = [...new Set([path.dirname(o.node), ...BASE_PATH])].join(":");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${esc(label)}</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>${esc(o.node)}</string>
\t\t<string>${esc(o.cli)}</string>
\t\t<string>daemon</string>
\t\t<string>tick</string>
\t</array>
\t<key>StartInterval</key>
\t<integer>${intervalSec}</integer>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>EnvironmentVariables</key>
\t<dict>
\t\t<key>PATH</key>
\t\t<string>${esc(pathEnv)}</string>
\t</dict>
\t<key>StandardOutPath</key>
\t<string>${esc(path.join(logDir, "daemon.out.log"))}</string>
\t<key>StandardErrorPath</key>
\t<string>${esc(path.join(logDir, "daemon.err.log"))}</string>
</dict>
</plist>
`;
}

export function plistPath(label: string = DEFAULT_LABEL, home: string = getHomeDir()): string {
	return path.join(home, "Library", "LaunchAgents", `${label}.plist`);
}

export function planInstall(o: LaunchdOptions, uid: number): LaunchdPlan {
	const { label } = validate(o);
	const plist = plistPath(label, o.home);
	return {
		label,
		plist,
		commands: [
			{ args: ["bootout", `gui/${uid}/${label}`], tolerateNotLoaded: true },
			{ args: ["bootstrap", `gui/${uid}`, plist], tolerateNotLoaded: false },
		],
	};
}

export function planUninstall(label: string, home: string | undefined, uid: number): LaunchdPlan {
	if (!LABEL_RE.test(label)) throw new Error(`launchd: invalid label: ${label}`);
	return {
		label,
		plist: plistPath(label, home),
		commands: [{ args: ["bootout", `gui/${uid}/${label}`], tolerateNotLoaded: true }],
	};
}

/** launchctl bootout exits 3 (No such process) or 113 when the service is not loaded. */
export function isNotLoadedError(code: number | undefined, stderr: string): boolean {
	return (
		code === 3 ||
		code === 113 ||
		/No such process|Could not find (specified )?service/i.test(stderr)
	);
}

export function parseLaunchctlPrint(out: string): { loaded: boolean; lastExit?: number } {
	const m = /last exit code = (-?\d+)/.exec(out);
	return m ? { loaded: true, lastExit: Number(m[1]) } : { loaded: true };
}

function assertDarwin(): void {
	if (process.platform !== "darwin") {
		throw new Error(`launchd is only available on macOS (this is ${process.platform}); refusing`);
	}
}

interface ExecError {
	code?: number | string;
	stderr?: string;
}

async function launchctl(cmd: LaunchctlCommand, attempts = 1): Promise<void> {
	try {
		await run("launchctl", cmd.args);
	} catch (e) {
		const err = e as ExecError;
		const code = typeof err.code === "number" ? err.code : undefined;
		// bootstrap right after bootout can race with teardown ("5: Input/output error").
		if (attempts > 1 && code === 5) {
			await new Promise((r) => setTimeout(r, 500));
			return launchctl(cmd, attempts - 1);
		}
		if (cmd.tolerateNotLoaded && isNotLoadedError(code, err.stderr ?? "")) return;
		throw new Error(`launchctl ${cmd.args[0]} failed: ${(err.stderr ?? String(e)).trim()}`);
	}
}

async function writeAtomic(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	await fs.writeFile(tmp, content, { mode: 0o644 });
	await fs.rename(tmp, file);
}

/** Idempotent: writes the plist, lints it, boots out any loaded copy, then bootstraps. macOS only. */
export async function installLaunchd(o: LaunchdOptions): Promise<void> {
	assertDarwin();
	const uid = process.getuid?.();
	if (uid === undefined) throw new Error("launchd: cannot determine uid");
	const plan = planInstall(o, uid);
	const { logDir } = validate(o);
	await fs.mkdir(logDir, { recursive: true, mode: 0o700 });
	await writeAtomic(plan.plist, renderPlist(o));
	await run("plutil", ["-lint", plan.plist]);
	const wasLoaded = (await launchdStatus(plan.label)).loaded;
	for (const c of plan.commands) {
		if (c.args[0] === "bootout" && !wasLoaded) continue; // exit codes for "not loaded" vary by macOS version
		await launchctl(c, c.args[0] === "bootstrap" ? 3 : 1);
	}
}

/**
 * Boots the agent out (unless `launchctl: false`) and removes the plist. Without
 * `launchctl: false` it refuses off macOS.
 */
export async function uninstallLaunchd(
	label: string = DEFAULT_LABEL,
	opts: { home?: string; launchctl?: boolean } = {},
): Promise<void> {
	const useLaunchctl = opts.launchctl ?? true;
	if (useLaunchctl) assertDarwin();
	const uid = process.getuid?.();
	if (uid === undefined) throw new Error("launchd: cannot determine uid");
	const plan = planUninstall(label, opts.home, uid);
	if (useLaunchctl) for (const c of plan.commands) await launchctl(c);
	await fs.rm(plan.plist, { force: true });
}

export async function launchdStatus(
	label: string = DEFAULT_LABEL,
): Promise<{ loaded: boolean; lastExit?: number }> {
	assertDarwin();
	const uid = process.getuid?.();
	if (uid === undefined) throw new Error("launchd: cannot determine uid");
	try {
		const { stdout } = await run("launchctl", ["print", `gui/${uid}/${label}`]);
		return parseLaunchctlPrint(stdout);
	} catch (e) {
		const err = e as ExecError;
		if (isNotLoadedError(typeof err.code === "number" ? err.code : undefined, err.stderr ?? "")) {
			return { loaded: false };
		}
		throw e;
	}
}

/** Size-cap rotation for the daemon logs: a file over `maxBytes` becomes `<name>.1` (replacing the old one). */
export async function rotateLogs(
	logDir: string,
	maxBytes: number = DEFAULT_LOG_MAX_BYTES,
): Promise<string[]> {
	let names: string[];
	try {
		names = await fs.readdir(logDir);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw e;
	}
	const rotated: string[] = [];
	for (const name of names.filter((n) => n.endsWith(".log"))) {
		const file = path.join(logDir, name);
		try {
			if ((await fs.stat(file)).size > maxBytes) {
				await fs.rename(file, `${file}.1`);
				rotated.push(file);
			}
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		}
	}
	return rotated;
}
