import * as fs from "node:fs";
import * as path from "node:path";
import { getInstallDir } from "../platform/paths.js";
import { ALL_ENVIRONMENTS, type Environment, getEnvironmentById } from "./environment.js";

const ENV_CONFIG_FILE = ".environments.json";

function getConfigPath(): string {
	return path.join(getInstallDir(), ENV_CONFIG_FILE);
}

/** Harnesses covered by cross-harness policy: enabled automatically when installed. */
const AUTO_ENABLED_IDS: readonly string[] = ["claude", "codex", "opencode", "pi"];

/**
 * Policy harnesses (claude, codex, opencode, pi) whose config directory exists.
 * Antigravity is never auto-enabled: it stays opt-in via `env enable`.
 */
function detectInstalledEnvironments(): string[] {
	const detected: string[] = [];
	for (const env of ALL_ENVIRONMENTS) {
		if (!AUTO_ENABLED_IDS.includes(env.id)) continue;
		try {
			fs.accessSync(env.getConfigDir());
			detected.push(env.id);
		} catch {
			// Config dir doesn't exist — tool not installed
		}
	}
	return detected;
}

/**
 * Returns the list of enabled environment IDs: the explicitly configured list
 * (via `env enable`/`env disable`) plus every policy harness whose config
 * directory exists. Antigravity is enabled only when listed explicitly. Falls
 * back to ["claude"] when nothing is configured or installed.
 */
export function getEnabledEnvironments(): string[] {
	let explicit: string[] = [];
	try {
		const content = fs.readFileSync(getConfigPath(), "utf-8");
		const parsed: unknown = JSON.parse(content);
		if (Array.isArray(parsed) && parsed.every((e): e is string => typeof e === "string")) {
			explicit = parsed;
		}
	} catch {
		// No file or parse error — fall through to auto-detection
	}
	const merged = [...explicit];
	for (const id of detectInstalledEnvironments()) {
		if (!merged.includes(id)) merged.push(id);
	}
	return merged.length > 0 ? merged : ["claude"];
}

/**
 * Writes the list of enabled environment IDs to the config file.
 */
export function setEnabledEnvironments(ids: string[]): void {
	// Validate all IDs are known
	for (const id of ids) {
		if (!getEnvironmentById(id)) {
			const known = ALL_ENVIRONMENTS.map((e) => e.id).join(", ");
			throw new Error(`Unknown environment: "${id}". Known environments: ${known}`);
		}
	}
	if (ids.length === 0) {
		throw new Error("At least one environment must be enabled");
	}
	const configPath = getConfigPath();
	fs.mkdirSync(path.dirname(configPath), { recursive: true });
	fs.writeFileSync(configPath, `${JSON.stringify(ids, null, 2)}\n`);
}

/**
 * Returns true when environments are auto-detected (no explicit config file).
 */
export function isAutoDetecting(): boolean {
	try {
		fs.accessSync(getConfigPath());
		return false;
	} catch {
		return true;
	}
}

/**
 * Removes the explicit environment config file so that environments
 * are auto-detected again on the next operation.
 */
export function resetEnvironmentConfig(): void {
	try {
		fs.unlinkSync(getConfigPath());
	} catch {
		// Already absent — nothing to do
	}
}

/**
 * Returns Environment instances for all enabled environments.
 */
export function getEnabledEnvironmentInstances(): Environment[] {
	const ids = getEnabledEnvironments();
	const envs: Environment[] = [];
	for (const id of ids) {
		const env = getEnvironmentById(id);
		if (env) envs.push(env);
	}
	return envs;
}
