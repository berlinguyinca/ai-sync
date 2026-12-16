import * as path from "node:path";
import type { Environment } from "../environment.js";
import { findEnvSkillBackups } from "../skill-backups.js";
import { claudeVerifier } from "./claude.js";
import { genericVerifier } from "./generic.js";
import { piVerifier } from "./pi.js";
import type { Verifier, VerifyOptions, VerifyResult } from "./types.js";
import { MAX_ISSUES } from "./types.js";

export type { Verifier, VerifyIssue, VerifyOptions, VerifyResult } from "./types.js";

/** Verifiers keyed by environment id. Environments without one use the generic check. */
const VERIFIERS = new Map<string, Verifier>([
	[claudeVerifier.id, claudeVerifier],
	[piVerifier.id, piVerifier],
]);

export function registerVerifier(verifier: Verifier): void {
	VERIFIERS.set(verifier.id, verifier);
}

export function getVerifier(envId: string): Verifier {
	return VERIFIERS.get(envId) ?? genericVerifier;
}

export async function verifyEnvironment(
	env: Environment,
	options?: VerifyOptions,
): Promise<VerifyResult> {
	const result = await getVerifier(env.id).verify(env, options);
	const configDir = env.getConfigDir();
	for (const backup of await findEnvSkillBackups(env)) {
		if (result.errors.length >= MAX_ISSUES) {
			result.truncated = true;
			break;
		}
		result.errors.push({
			path: path.relative(configDir, backup),
			problem: "backup directory inside skills dir (run `ai-sync verify --fix-backups`)",
			code: "BACKUP_IN_SKILL_DIR",
		});
		result.ok = false;
	}
	return result;
}
