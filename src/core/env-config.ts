import * as fs from "node:fs";
import * as path from "node:path";
import { getInstallDir } from "../platform/paths.js";
import { ALL_ENVIRONMENTS, type Environment, getEnvironmentById } from "./environment.js";

const ENV_CONFIG_FILE = ".environments.json";

function getConfigPath(): string {
	return path.join(getInstallDir(), ENV_CONFIG_FILE);
}

/** Used when nothing is configured. Every other tool is opt-in: its files get pushed. */
const DEFAULT_ENABLED: readonly string[] = ["claude"];

/**
 * Returns the list of enabled environment IDs: exactly the configured list (`env enable` /
 * `env disable`), or claude alone when there is none or the file is unusable. A tool that is
 * merely installed is never enabled by itself, because enabling publishes its config.
 */
export function getEnabledEnvironments(): string[] {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(getConfigPath(), "utf-8"));
		if (
			Array.isArray(parsed) &&
			parsed.length > 0 &&
			parsed.every((e): e is string => typeof e === "string")
		) {
			return parsed;
		}
	} catch {
		// No file or parse error: use the default
	}
	return [...DEFAULT_ENABLED];
}

/** Harnesses covered by cross-harness policy. */
const POLICY_IDS: readonly string[] = ["claude", "codex", "opencode", "pi"];

/**
 * Policy harnesses whose config directory exists. Only for work that stays on this machine,
 * such as rendering policy files: being installed never makes a tool sync.
 */
export function getInstalledPolicyHarnesses(): string[] {
	return ALL_ENVIRONMENTS.filter(
		(env) => POLICY_IDS.includes(env.id) && fs.existsSync(env.getConfigDir()),
	).map((env) => env.id);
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
 * Returns true when no environments were configured, so the default (claude alone) applies.
 * The name predates opt-in environments and is kept for API compatibility.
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
 * Removes the environment config file, so the default (claude alone) applies again.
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
