import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Environment } from "./environment.js";

/**
 * Gateway-only policy for Pi's `models.json`: every Pi instance
 * points at one gateway. `models.json` holds the device's API key, so it is never
 * synced (see the Pi ignore patterns); this module checks and repairs the local
 * file in place instead. Only provider ids and hostnames are ever reported: never
 * URLs, keys or other file contents.
 */

/** Hosts a Pi provider may point at unless `tools/sync-config.json` says otherwise. */
export const DEFAULT_PI_GATEWAY_HOSTS: readonly string[] = ["llm.metabolomics.us"];

export interface PiProviderViolation {
	providerId: string;
	/** The offending hostname, or a description when there is none to show. */
	host: string;
}

export type PiModelsCheck =
	| { status: "absent" }
	| { status: "unreadable"; problem: string }
	| { status: "checked"; providers: number; violations: PiProviderViolation[] };

/** Lower-case, no IPv6 brackets, no trailing dot, so `[::1]` and `host.` match `::1` and `host`. */
function normalizeHost(host: string): string {
	return host
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
}

const isLoopback = (host: string) =>
	host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);

/**
 * The hostname of a provider's `baseUrl` and whether it is acceptable
 * transport, or `undefined` when there is no valid URL. A plaintext
 * (non-https) URL to a non-loopback host would send the provider's API key
 * unencrypted. A port is allowed: a gateway may listen on one.
 */
function hostOf(baseUrl: unknown): { host: string; secure: boolean } | undefined {
	if (typeof baseUrl !== "string" || baseUrl.length === 0) return undefined;
	try {
		const url = new URL(baseUrl);
		const host = normalizeHost(url.hostname);
		return { host, secure: url.protocol === "https:" || isLoopback(host) };
	} catch {
		return undefined;
	}
}

type ModelsJson = { providers?: Record<string, { baseUrl?: unknown }> } & Record<string, unknown>;

function findViolations(config: ModelsJson, hosts: readonly string[]): PiProviderViolation[] {
	if (hosts.includes("*")) return [];
	const allowed = hosts.map((h) => normalizeHost(h.trim()));
	const violations: PiProviderViolation[] = [];
	for (const [providerId, provider] of Object.entries(config.providers ?? {})) {
		const target = hostOf(provider?.baseUrl);
		if (target === undefined) {
			violations.push({ providerId, host: "(no valid baseUrl)" });
		} else if (!allowed.includes(target.host)) {
			violations.push({ providerId, host: target.host });
		} else if (!target.secure) {
			violations.push({ providerId, host: `${target.host}, not https` });
		}
	}
	return violations;
}

async function readModels(modelsPath: string): Promise<{ raw: string; config: ModelsJson } | null> {
	let raw: string;
	try {
		raw = await fs.readFile(modelsPath, "utf-8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new Error("cannot read file");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("invalid JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("not a JSON object");
	}
	const providers = (parsed as { providers?: unknown }).providers;
	if (
		providers !== undefined &&
		(!providers || typeof providers !== "object" || Array.isArray(providers))
	) {
		throw new Error("providers is not a JSON object");
	}
	return { raw, config: parsed as ModelsJson };
}

/** Read-only: which providers in `modelsPath` fall outside `hosts`. */
export async function checkPiModels(
	modelsPath: string,
	hosts: readonly string[] = DEFAULT_PI_GATEWAY_HOSTS,
): Promise<PiModelsCheck> {
	try {
		const loaded = await readModels(modelsPath);
		if (!loaded) return { status: "absent" };
		return {
			status: "checked",
			providers: Object.keys(loaded.config.providers ?? {}).length,
			violations: findViolations(loaded.config, hosts),
		};
	} catch (err) {
		return { status: "unreadable", problem: (err as Error).message };
	}
}

export interface PiRepairResult {
	removed: PiProviderViolation[];
	/** Backup taken before the rewrite (same mode as the original, holds the key). */
	backupPath?: string;
}

const KEEP_BACKUPS = 5;

/** Backups hold the API key; keep only the newest few so repeated repairs cannot pile them up. */
async function pruneBackups(modelsPath: string, keep: string): Promise<void> {
	const dir = path.dirname(modelsPath);
	// Only backups this tool wrote (`<file>.bak-<yyyymmdd>-<hhmmss>-<ms>Z-<uuid>`): hand-made copies are never touched.
	const ours = new RegExp(
		`^${path.basename(modelsPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.bak-\\d{8}-\\d{6}-\\d{3}Z-[0-9a-f-]{36}$`,
	);
	const names = (await fs.readdir(dir))
		.filter((n) => ours.test(n) && path.join(dir, n) !== keep)
		.sort();
	for (const name of names.slice(0, Math.max(0, names.length - (KEEP_BACKUPS - 1)))) {
		await fs.rm(path.join(dir, name), { force: true });
	}
}

/**
 * Remove providers outside `hosts` from `modelsPath`. Takes a `.bak-<stamp>-<uuid>`
 * backup beside the file first and rewrites atomically, preserving the mode. Writes
 * nothing when the file already complies. Everything else in the file is kept.
 */
export async function repairPiModels(
	modelsPath: string,
	hosts: readonly string[] = DEFAULT_PI_GATEWAY_HOSTS,
): Promise<PiRepairResult> {
	const loaded = await readModels(modelsPath);
	if (!loaded) return { removed: [] };
	const removed = findViolations(loaded.config, hosts);
	if (removed.length === 0) return { removed };

	const info = await fs.lstat(modelsPath);
	if (info.isSymbolicLink()) {
		throw new Error("models.json is a symlink; not replaced (fix the link target by hand)");
	}
	const mode = info.mode & 0o777;
	const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").replace(".", "-");
	const backupPath = `${modelsPath}.bak-${stamp}-${randomUUID()}`;
	await fs.copyFile(modelsPath, backupPath, fs.constants.COPYFILE_EXCL);
	await fs.chmod(backupPath, mode);

	const drop = new Set(removed.map((v) => v.providerId));
	const providers = Object.fromEntries(
		Object.entries(loaded.config.providers ?? {}).filter(([id]) => !drop.has(id)),
	);
	const tmp = path.join(path.dirname(modelsPath), `.models.json.tmp-${randomUUID()}`);
	try {
		await fs.writeFile(tmp, `${JSON.stringify({ ...loaded.config, providers }, null, 1)}\n`, {
			mode: 0o600,
		});
		await fs.chmod(tmp, mode);
		await fs.rename(tmp, modelsPath);
	} catch (err) {
		await fs.rm(tmp, { force: true });
		await fs.rm(backupPath, { force: true });
		throw err;
	}
	await pruneBackups(modelsPath, backupPath).catch(() => {});
	return { removed, backupPath };
}

export interface PiGatewayEnforcement {
	hosts: readonly string[];
	repair: boolean;
}

export interface PiGatewayReport {
	level: "info" | "warn" | "error";
	message: string;
}

const describe = (v: readonly PiProviderViolation[]) =>
	v.map((x) => `${x.providerId} (${x.host})`).join(", ");

/**
 * The policy as `ai-sync pull` applies it: for the enabled Pi environment, report
 * providers outside the gateway hosts and, when `repair` is on, remove them.
 * Returns one report per finding; empty when compliant, absent or not applicable.
 */
export async function enforcePiGateway(
	environments: readonly Environment[],
	{ hosts, repair }: PiGatewayEnforcement,
): Promise<PiGatewayReport[]> {
	const reports: PiGatewayReport[] = [];
	if (hosts.includes("*")) return reports;
	for (const env of environments.filter((e) => e.id === "pi")) {
		const modelsPath = path.join(env.getConfigDir(), "models.json");
		const check = await checkPiModels(modelsPath, hosts);
		if (check.status === "unreadable") {
			reports.push({
				level: "warn",
				message: `pi models.json: ${check.problem}; gateway policy not checked`,
			});
		} else if (check.status === "checked" && check.violations.length > 0) {
			const allowed = hosts.join(", ");
			if (!repair) {
				reports.push({
					level: "warn",
					message: `pi models.json has providers outside ${allowed}: ${describe(check.violations)} (repair is off)`,
				});
				continue;
			}
			try {
				const fixed = await repairPiModels(modelsPath, hosts);
				reports.push({
					level: "warn",
					message: `pi models.json: removed providers outside ${allowed}: ${describe(fixed.removed)}${fixed.backupPath ? `; backup at ${fixed.backupPath}` : ""}`,
				});
			} catch (err) {
				reports.push({
					level: "error",
					message: `pi models.json: could not remove providers outside ${allowed} (${describe(check.violations)}): ${(err as Error).message}`,
				});
			}
		}
	}
	return reports;
}
