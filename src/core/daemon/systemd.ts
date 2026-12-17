import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getHomeDir } from "../../platform/paths.js";

export const DEFAULT_UNIT = "ai-sync";
export const DEFAULT_INTERVAL_SEC = 300;
const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const BASE_PATH = ["/usr/local/bin", "/usr/bin", "/bin"];

export interface SystemdOptions {
	/** Unit base name (`<name>.service` / `<name>.timer`). */
	unit?: string;
	/** Absolute path to the node binary (units do not get the login-shell/nvm PATH). */
	node: string;
	/** Absolute path to the ai-sync CLI entry (dist/cli.js). */
	cli: string;
	intervalSec?: number;
	/** Home used to resolve the unit directory (default `getHomeDir()`). */
	home?: string;
	/** Overrides `$XDG_CONFIG_HOME` when resolving the unit directory. */
	configHome?: string;
}

export interface SystemctlCommand {
	cmd: "systemctl";
	args: string[];
	/** True when "unit not loaded / not found" failures are expected and fine. */
	tolerateNotLoaded: boolean;
}

export interface SystemdPlan {
	unit: string;
	serviceFile: string;
	timerFile: string;
	commands: SystemctlCommand[];
}

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs an external command and reports its exit code (never throws on non-zero). */
export type Runner = (cmd: string, args: string[]) => Promise<RunResult>;

export const defaultRunner: Runner = (cmd, args) =>
	new Promise((resolve, reject) => {
		execFile(cmd, args, (err, stdout, stderr) => {
			if (!err) return resolve({ code: 0, stdout, stderr });
			const e = err as NodeJS.ErrnoException & { code?: number | string };
			if (typeof e.code === "number") return resolve({ code: e.code, stdout, stderr });
			reject(err);
		});
	});

function requireAbsolute(what: string, p: string): void {
	if (!path.isAbsolute(p)) throw new Error(`systemd: ${what} must be an absolute path: ${p}`);
	if ([...p].some((c) => c.charCodeAt(0) < 0x20)) {
		throw new Error(`systemd: ${what} contains a control character`);
	}
}

function validate(o: SystemdOptions): { unit: string; intervalSec: number } {
	const unit = o.unit ?? DEFAULT_UNIT;
	if (!UNIT_RE.test(unit)) throw new Error(`systemd: invalid unit name: ${unit}`);
	const intervalSec = o.intervalSec ?? DEFAULT_INTERVAL_SEC;
	if (!Number.isInteger(intervalSec) || intervalSec < 1) {
		throw new Error(`systemd: interval must be a positive integer of seconds: ${intervalSec}`);
	}
	requireAbsolute("node", o.node);
	if (path.dirname(o.node).includes(":"))
		throw new Error("systemd: node directory must not contain ':'");
	requireAbsolute("cli", o.cli);
	return { unit, intervalSec };
}

/** Quote one word for ExecStart=/Environment=: escape `\`, `"`, and the `%` / `$` expanders. */
function q(s: string): string {
	const e = s
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/%/g, "%%")
		.replace(/\$/g, "$$$$");
	return `"${e}"`;
}

/** Environment= does no `$` expansion, so only `\\`, `"` and `%` are escaped. */
function qEnv(s: string): string {
	return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

function interval(sec: number): string {
	return sec % 60 === 0 ? `${sec / 60}min` : `${sec}s`;
}

/** Pure: the service and timer units. No secrets; PATH leads with node's directory. */
export function renderUnits(o: SystemdOptions): { service: string; timer: string } {
	const { unit, intervalSec } = validate(o);
	const pathEnv = [...new Set([path.dirname(o.node), ...BASE_PATH])].join(":");
	const service = `[Unit]
Description=ai-sync daemon tick

[Service]
Type=oneshot
Environment=${qEnv(`PATH=${pathEnv}`)}
ExecStart=${q(o.node)} ${q(o.cli)} daemon tick
`;
	const timer = `[Unit]
Description=Run ai-sync daemon tick every ${interval(intervalSec)} (${unit}.service)

[Timer]
OnBootSec=1min
OnUnitActiveSec=${interval(intervalSec)}
Unit=${unit}.service

[Install]
WantedBy=timers.target
`;
	return { service, timer };
}

/** `$XDG_CONFIG_HOME/systemd/user` (absolute XDG value only), else `<home>/.config/systemd/user`. */
export function unitDir(o: { home?: string; configHome?: string } = {}): string {
	const xdg = o.configHome ?? process.env.XDG_CONFIG_HOME;
	const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(o.home ?? getHomeDir(), ".config");
	return path.join(base, "systemd", "user");
}

function files(unit: string, o: { home?: string; configHome?: string }) {
	const dir = unitDir(o);
	return {
		serviceFile: path.join(dir, `${unit}.service`),
		timerFile: path.join(dir, `${unit}.timer`),
	};
}

const cmd = (args: string[], tolerateNotLoaded = false): SystemctlCommand => ({
	cmd: "systemctl",
	args: ["--user", ...args],
	tolerateNotLoaded,
});

/** Pure plan: where the units go and which systemctl calls follow the write. */
export function planInstall(o: SystemdOptions): SystemdPlan {
	const { unit } = validate(o);
	return {
		unit,
		...files(unit, o),
		commands: [
			cmd(["daemon-reload"]),
			cmd(["enable", "--now", `${unit}.timer`]),
			// enable --now does not re-arm an already-active timer, so pick up a changed interval.
			cmd(["restart", `${unit}.timer`]),
		],
	};
}

/** Pure plan: disable first, remove the files, then reload (reload is `afterRemove`). */
export function planUninstall(
	unit: string = DEFAULT_UNIT,
	o: { home?: string; configHome?: string } = {},
): SystemdPlan & { afterRemove: SystemctlCommand[] } {
	if (!UNIT_RE.test(unit)) throw new Error(`systemd: invalid unit name: ${unit}`);
	return {
		unit,
		...files(unit, o),
		commands: [cmd(["disable", "--now", `${unit}.timer`], true)],
		afterRemove: [cmd(["daemon-reload"])],
	};
}

function assertLinux(): void {
	if (process.platform !== "linux") {
		throw new Error(`systemd is only available on Linux (this is ${process.platform}); refusing`);
	}
}

async function exec(c: SystemctlCommand, run: Runner): Promise<void> {
	const r = await run(c.cmd, c.args);
	if (r.code === 0) return;
	if (
		c.tolerateNotLoaded &&
		/Unit \S+ (is )?not loaded|Unit \S+ not found|does not exist/i.test(r.stderr)
	) {
		return;
	}
	throw new Error(`systemctl ${c.args.slice(1).join(" ")} failed: ${r.stderr.trim()}`);
}

async function writeAtomic(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	await fs.writeFile(tmp, content, { mode: 0o644 });
	await fs.rename(tmp, file);
}

/**
 * Idempotent: writes both units atomically, then daemon-reload and `enable --now`.
 * Without an injected `run` it refuses off Linux.
 */
export async function installSystemd(o: SystemdOptions, run?: Runner): Promise<SystemdPlan> {
	if (!run) assertLinux();
	const runner = run ?? defaultRunner;
	const plan = planInstall(o);
	const units = renderUnits(o);
	await writeAtomic(plan.serviceFile, units.service);
	await writeAtomic(plan.timerFile, units.timer);
	for (const c of plan.commands) await exec(c, runner);
	return plan;
}

export async function uninstallSystemd(
	unit: string = DEFAULT_UNIT,
	opts: { home?: string; configHome?: string; run?: Runner } = {},
): Promise<SystemdPlan> {
	if (!opts.run) assertLinux();
	const runner = opts.run ?? defaultRunner;
	const plan = planUninstall(unit, opts);
	for (const c of plan.commands) await exec(c, runner);
	await fs.rm(plan.serviceFile, { force: true });
	await fs.rm(plan.timerFile, { force: true });
	for (const c of plan.afterRemove) await exec(c, runner);
	return plan;
}

export interface SystemdStatus {
	active: boolean;
	enabled: boolean;
	/** Whether the user's systemd instance survives logout (`loginctl enable-linger`). */
	linger: boolean;
	warnings: string[];
}

export const LINGER_WARNING =
	"linger is off: the timer stops when you log out and will not run on a headless box; run `loginctl enable-linger` once";

/** Read-only: queries is-active, is-enabled and Linger. Never changes system state. */
export async function systemdStatus(
	unit: string = DEFAULT_UNIT,
	run?: Runner,
	uid: number | undefined = process.getuid?.(),
): Promise<SystemdStatus> {
	if (!run) assertLinux();
	if (!UNIT_RE.test(unit)) throw new Error(`systemd: invalid unit name: ${unit}`);
	const runner = run ?? defaultRunner;
	const active = (await runner("systemctl", ["--user", "is-active", `${unit}.timer`])).code === 0;
	const enabled = (await runner("systemctl", ["--user", "is-enabled", `${unit}.timer`])).code === 0;
	const l = await runner("loginctl", [
		"show-user",
		uid === undefined ? "" : String(uid),
		"--property=Linger",
		"--value",
	]);
	const linger = l.code === 0 && l.stdout.trim() === "yes";
	return { active, enabled, linger, warnings: linger ? [] : [LINGER_WARNING] };
}
