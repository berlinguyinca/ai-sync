import * as path from "node:path";
import type { Environment } from "../environment.js";
import { checkPiModels, DEFAULT_PI_GATEWAY_HOSTS } from "../pi-gateway-policy.js";
import { genericVerifier } from "./generic.js";
import type { Verifier, VerifyOptions, VerifyResult } from "./types.js";
import { MAX_ISSUES } from "./types.js";

/**
 * Pi: the generic JSON check plus the gateway-only policy for `models.json`
 * (a local file that is never synced). Read-only; reports provider ids and
 * hostnames only.
 */
export const piVerifier: Verifier = {
	id: "pi",
	async verify(env: Environment, options?: VerifyOptions): Promise<VerifyResult> {
		const result = await genericVerifier.verify(env, options);
		const hosts = options?.piGatewayHosts ?? DEFAULT_PI_GATEWAY_HOSTS;
		const check = await checkPiModels(path.join(env.getConfigDir(), "models.json"), hosts);
		result.checked["pi providers"] = check.status === "checked" ? check.providers : 0;
		if (check.status === "unreadable") {
			result.warnings.push({ path: "models.json", problem: check.problem });
		} else if (check.status === "checked") {
			for (const v of check.violations) {
				if (result.errors.length >= MAX_ISSUES) {
					result.truncated = true;
					break;
				}
				result.errors.push({
					path: "models.json",
					problem: `provider "${v.providerId}" points at ${v.host}, not ${hosts.join(", ")}`,
					code: "PI_PROVIDER_NOT_GATEWAY",
				});
				result.ok = false;
			}
		}
		return result;
	},
};
