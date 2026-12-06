import * as fs from "node:fs/promises";
import { isIP } from "node:net";
import * as path from "node:path";
import { z } from "zod";
import { DEFAULT_PI_GATEWAY_HOSTS } from "./pi-gateway-policy.js";

/**
 * Schema for `tools/sync-config.json` in the sync repo.
 *
 * `plugins` defaults to true (plugin files are synced, the historical behaviour).
 * When false, the claude environment's plugin sync patterns are treated as empty
 * in every code path: nothing under `plugins/` is pushed, pulled, backed up,
 * diffed or deleted.
 *
 * `exclude` (optional) is a list of glob patterns, relative to each environment's
 * config root (e.g. `skills/autospec*` for `~/.claude/skills/autospec*`), that are
 * never pushed, pulled, diffed or deleted. Same glob dialect as the built-in ignore
 * patterns (see `isPathIgnored` in manifest.ts). NOTE: CLIs older than the release
 * that added `exclude` reject a config containing it (strict schema); see
 * docs/sync-config.md "Rollout order".
 *
 * `piGatewayHosts` lists the hostnames Pi's `models.json` providers may point at
 * (default: the metabolomics gateway; `["*"]` disables the check). `piGatewayRepair`
 * (default true) makes `ai-sync pull` remove providers outside that list, with a
 * backup; false only reports them. See docs/pi-gateway-policy.md.
 *
 * `verify` defaults to false. When true, `ai-sync pull` runs the read-only
 * verifier for each pulled environment after applying (see docs/verify.md).
 */
/** A bare hostname or IP (what `new URL(...).hostname` yields), or `*`. URLs and host:port can never match. */
function isHostEntry(value: string): boolean {
	// No trimming: the enforcement code compares the raw entries, so padding must be rejected, not tolerated.
	const h = value;
	if (h === "*") return true;
	if (h.length === 0 || /[\s/@?#*]|[^\x21-\x7e]/.test(h)) return false;
	const bare = h.replace(/^\[|\]$/g, "");
	if (h.includes(":") && isIP(bare) === 0) return false;
	// The enforcement compares against `new URL(baseUrl).hostname`, which rewrites IP literals
	// (`10.0.0.01` -> `10.0.0.1`, `0:0::1` -> `::1`): an entry that is not already in that form never matches.
	try {
		const canonical = new URL(`http://${bare.includes(":") ? `[${bare}]` : bare}`).hostname.replace(
			/^\[|\]$/g,
			"",
		);
		const strip = (x: string) => x.toLowerCase().replace(/\.$/, "");
		return strip(canonical) === strip(bare);
	} catch {
		return false;
	}
}

export const SyncConfigSchema = z.strictObject({
	plugins: z.boolean().default(true),
	verify: z.boolean().default(false),
	piGatewayHosts: z
		.array(
			z.string().refine(isHostEntry, {
				message:
					'must be a bare hostname (no scheme, port or path), an IP address in canonical form (as `new URL` prints it), or "*" (use the punycode form for non-ASCII names)',
			}),
		)
		.min(1)
		.default([...DEFAULT_PI_GATEWAY_HOSTS]),
	piGatewayRepair: z.boolean().default(true),
	exclude: z
		.array(z.string().refine((p) => p.trim().length > 0, { message: "must not be empty" }))
		.optional(),
});

export type SyncConfig = z.infer<typeof SyncConfigSchema>;

/** Default config (plugins synced). */
export function defaultSyncConfig(): SyncConfig {
	return SyncConfigSchema.parse({});
}

/**
 * Loads `<syncRepoDir>/tools/sync-config.json`. If the file is absent, returns
 * the schema defaults. If the file is present but malformed or has unknown
 * keys, throws an error that tells the user how to fix it (it never silently
 * falls back to syncing plugins).
 */
export async function loadSyncConfig(syncRepoDir: string): Promise<SyncConfig> {
	const configPath = path.join(syncRepoDir, "tools", "sync-config.json");
	let raw: string;
	try {
		raw = await fs.readFile(configPath, "utf-8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return defaultSyncConfig();
		}
		throw err;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(
			`Invalid JSON in ${configPath}: ${(err as Error).message}. ` +
				`Fix the file (expected e.g. {"plugins": false}) or delete it to restore defaults.`,
		);
	}
	const result = SyncConfigSchema.safeParse(parsed);
	if (!result.success) {
		const problems = result.error.issues.map((issue) => {
			if (issue.code === "unrecognized_keys") {
				return `unknown key(s) ${issue.keys.map((k) => `"${k}"`).join(", ")} (allowed: "plugins", "verify", "exclude", "piGatewayHosts", "piGatewayRepair")`;
			}
			return `${issue.path.join(".") || "(root)"}: ${issue.message}`;
		});
		throw new Error(
			`Invalid ${configPath}: ${problems.join("; ")}. ` +
				`Fix the file (expected e.g. {"plugins": false}) or delete it to restore defaults.`,
		);
	}
	return result.data;
}
