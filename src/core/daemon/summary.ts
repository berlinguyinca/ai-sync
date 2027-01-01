import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getStateDir, getSyncRepoDir } from "../../platform/paths.js";
import { getEnabledEnvironmentInstances } from "../env-config.js";
import { isHeldFor, readHeld } from "../held-conflicts.js";
import {
	DEFAULT_LABEL,
	installLaunchd,
	type LaunchdOptions,
	launchdStatus,
	uninstallLaunchd,
} from "./launchd.js";
import {
	DEFAULT_UNIT,
	installSystemd,
	type Runner,
	systemdStatus,
	uninstallSystemd,
} from "./systemd.js";
import { type DaemonState, readDaemonState } from "./tick.js";

export interface InstallSpec {
	node: string;
	cli: string;
	intervalSec?: number;
}

export interface BackendStatus {
	installed: boolean;
	warnings: string[];
}

/** One scheduler (launchd or systemd) behind a common surface. */
export interface DaemonBackend {
	name: "launchd" | "systemd";
	install(spec: InstallSpec): Promise<void>;
	uninstall(): Promise<void>;
	status(): Promise<BackendStatus>;
}

/** Output sink; the CLI wires it to the console, tests collect the lines. */
export interface Io {
	log: (line: string) => void;
	error: (line: string) => void;
}

export const consoleIo: Io = {
	log: (l) => console.log(l),
	error: (l) => console.error(l),
};

export interface BackendEnv {
	io?: Io;
	platform?: NodeJS.Platform;
	/** Home for unit/plist paths (tests). */
	home?: string;
	configHome?: string;
	/** systemctl/loginctl runner (tests); real one when absent. */
	run?: Runner;
}

/** darwin → launchd, linux → systemd, anything else (win32 …) → null (unsupported). */
export function daemonBackend(env: BackendEnv = {}): DaemonBackend | null {
	const platform = env.platform ?? process.platform;
	if (platform === "darwin") {
		return {
			name: "launchd",
			install: (s) => installLaunchd({ ...s, home: env.home } satisfies LaunchdOptions),
			uninstall: () => uninstallLaunchd(DEFAULT_LABEL, { home: env.home }),
			status: async () => ({
				installed: (await launchdStatus(DEFAULT_LABEL)).loaded,
				warnings: [],
			}),
		};
	}
	if (platform === "linux") {
		const o = { home: env.home, configHome: env.configHome };
		return {
			name: "systemd",
			install: async (s) => {
				await installSystemd({ ...s, ...o }, env.run);
			},
			uninstall: async () => {
				await uninstallSystemd(DEFAULT_UNIT, { ...o, run: env.run });
			},
			status: async () => {
				const st = await systemdStatus(DEFAULT_UNIT, env.run);
				return { installed: st.enabled || st.active, warnings: st.warnings };
			},
		};
	}
	return null;
}

export interface ConflictRecord {
	recordedAt?: string;
	stage?: string;
	/** Repo-relative paths only, control characters stripped; never file contents. */
	files: string[];
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const safe = (s: string): string =>
	// biome-ignore lint/suspicious/noControlCharactersInRegex: sanitising untrusted text
	s.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 300);

/** Reads `<stateDir>/conflict.json` written by the ingest gate; null when absent or unreadable. */
export async function readConflict(
	stateDir: string = getStateDir(),
): Promise<ConflictRecord | null> {
	try {
		const raw: unknown = JSON.parse(
			await fs.readFile(path.join(stateDir, "conflict.json"), "utf-8"),
		);
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
		const r = raw as Record<string, unknown>;
		const str = (v: unknown): string | undefined => (typeof v === "string" ? safe(v) : undefined);
		const files = Array.isArray(r.files)
			? r.files.filter((f): f is string => typeof f === "string").map(safe)
			: [];
		return { recordedAt: str(r.recordedAt), stage: str(r.stage), files };
	} catch {
		return null;
	}
}

export interface DaemonSummary {
	platform: string;
	supported: boolean;
	/** null when the scheduler could not be queried. */
	installed: boolean | null;
	lastTickAt: string | null;
	lastResult: DaemonState["lastResult"] | null;
	lastError?: string;
	conflict: ConflictRecord | null;
	/** Files of enabled tools changed on both sides; nothing is published until they are settled. */
	held: string[];
	warnings: string[];
}

/** Holds that stop the daemon: those of the sync repo it works on, for tools that are enabled. */
async function heldForDaemon(repoDir: string, stateDir: string): Promise<string[]> {
	const present = await fs.access(repoDir).then(
		() => true,
		() => false,
	);
	const held = present ? await readHeld(repoDir, stateDir) : [];
	const enabled = getEnabledEnvironmentInstances();
	return held.filter((p) => isHeldFor(p, enabled)).map(safe);
}

export async function daemonSummary(
	env: BackendEnv & { stateDir?: string; repoDir?: string } = {},
): Promise<DaemonSummary> {
	const backend = daemonBackend(env);
	const stateDir = env.stateDir ?? getStateDir();
	const state = await readDaemonState(stateDir);
	let installed: boolean | null = false;
	let warnings: string[] = [];
	if (backend) {
		try {
			({ installed, warnings } = await backend.status());
		} catch (e) {
			installed = null;
			warnings = [`could not query ${backend.name}: ${message(e)}`];
		}
	}
	let held: string[] = [];
	try {
		held = await heldForDaemon(env.repoDir ?? getSyncRepoDir(), stateDir);
	} catch (e) {
		warnings = [...warnings, `could not read held conflicts: ${safe(message(e))}`];
	}
	return {
		platform: env.platform ?? process.platform,
		supported: backend !== null,
		installed,
		lastTickAt: state.lastTickAt ?? null,
		lastResult: state.lastResult ?? null,
		...(state.lastError ? { lastError: safe(state.lastError) } : {}),
		conflict: await readConflict(stateDir),
		held,
		warnings,
	};
}

/**
 * Machine-checkable health for `daemon status --check`. Unhealthy: scheduler missing
 * (when supported) or unknown, last tick error/conflict/blocked, or a recorded conflict.
 */
export function daemonHealthy(s: DaemonSummary): boolean {
	if (s.supported && s.installed === false) return false;
	if (s.installed === null) return false;
	if (s.lastResult === "error" || s.lastResult === "conflict" || s.lastResult === "blocked") {
		return false;
	}
	return s.conflict === null;
}

/** Human lines for `daemon status` and the Daemon section of `ai-sync status`. */
export function formatDaemonSummary(s: DaemonSummary): string[] {
	const lines: string[] = [];
	if (!s.supported) lines.push(`unsupported on ${s.platform}: no scheduler integration`);
	else lines.push(`installed: ${s.installed === null ? "unknown" : s.installed ? "yes" : "no"}`);
	lines.push(
		s.lastTickAt ? `last tick: ${s.lastTickAt} (${s.lastResult ?? "unknown"})` : "last tick: never",
	);
	if (s.lastError) lines.push(`last error: ${s.lastError}`);
	if (s.conflict) {
		lines.push(
			`conflict recorded${s.conflict.recordedAt ? ` at ${s.conflict.recordedAt}` : ""}${s.conflict.stage ? ` (${s.conflict.stage})` : ""}:`,
		);
		for (const f of s.conflict.files) lines.push(`  ${f}`);
	}
	if (s.held.length > 0) {
		lines.push(
			"not in line with the repo after a pull; the daemon publishes nothing until settled:",
		);
		for (const f of s.held) lines.push(`  ${f}`);
		lines.push("keep your version: ai-sync push; take the repo's: ai-sync pull --force");
	}
	for (const w of s.warnings) lines.push(`warning: ${w}`);
	return lines;
}
