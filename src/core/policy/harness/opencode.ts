import * as path from "node:path";
import { mergeJson, parseJsonObject } from "../merge-json.js";
import type { FloorRule, Policy } from "../schema.js";
import type { HarnessRender, RenderCtx } from "../write.js";
import { isPlainObject, type PlainObject, WriteError } from "../write-errors.js";

/**
 * OpenCode renderer for permissions.
 * Spec: docs/specs/2026-11-30-cross-harness-policy-design.md (§Permissions, §Hard-deny floor).
 *
 * OpenCode permission rules are evaluated in order and the LAST matching rule wins
 * (https://opencode.ai/docs/permissions: "the last matching rule wins ... put the catch-all `*`
 * first and more specific rules after it"). So `"*": "allow"` must come first and the floor
 * `deny` entries after it; JSON object key order is preserved, which is why the bash map is
 * built `*` first. Never emit `ask`: OpenCode must not prompt.
 */

const ALLOW = "allow";
const DENY = "deny";

/**
 * Floor kind -> OpenCode bash glob patterns (`*` = any chars). Kind-templated like the Claude
 * renderer; no `rm -rf /*` entries since they would also deny `rm -rf /tmp/x`.
 */
const DENY_BY_KIND: Record<FloorRule["kind"], string[]> = {
	"rm-root": [
		"rm -rf /",
		"rm -fr /",
		"rm -rf ~",
		"rm -rf ~/",
		"rm -fr ~",
		"rm -rf $HOME",
		"rm -fr $HOME",
	],
	"force-push-main": ["main", "master"].flatMap((b) => [
		`git push --force origin ${b}*`,
		`git push -f origin ${b}*`,
		`git push --force-with-lease origin ${b}*`,
		`git push origin +${b}*`,
		`git push origin --delete ${b}*`,
	]),
	"ssh-destructive": ["ssh *zfs destroy*", "ssh *sudo rm*"],
};

/** Bash deny globs for one floor rule. */
export function toOpenCodeBashDeny(rule: FloorRule): string[] {
	return [...DENY_BY_KIND[rule.kind]];
}

function permissionBlock(p: Policy): PlainObject {
	const bash: Record<string, string> = { "*": ALLOW };
	for (const g of p.permissions.denyFloor.flatMap(toOpenCodeBashDeny)) bash[g] = DENY;
	// Top-level `*` first: any permission key without an explicit entry would otherwise default to ask.
	return { "*": ALLOW, edit: ALLOW, webfetch: ALLOW, bash };
}

/**
 * Custom `writeOwned` merge: replaces top-level `permission` and every existing
 * `agent.<name>.permission` (so agent overrides cannot reintroduce `ask`); other agent keys
 * and all other top-level keys survive.
 */
export function openCodePermissionsMerge(current: string | null, next: unknown): string {
	if (!isPlainObject(next) || !isPlainObject(next.permission))
		throw new WriteError("next.permission must be an object");
	const permission = next.permission;
	const existing: PlainObject =
		current === null || current.trim() === "" ? {} : parseJsonObject(current, "existing file");
	const out: PlainObject = { permission };
	if (existing.agent !== undefined) {
		if (!isPlainObject(existing.agent))
			throw new WriteError("agent is not an object; refusing to overwrite");
		const agent: PlainObject = {};
		for (const [name, def] of Object.entries(existing.agent)) {
			agent[name] = isPlainObject(def) && "permission" in def ? { ...def, permission } : def;
		}
		out.agent = agent;
	}
	return mergeJson(current, out, ["permission", "agent"]);
}

/** Render the OpenCode `permission` block for `opencode.json`. */
export function renderOpenCodePermissions(p: Policy, ctx: RenderCtx): HarnessRender {
	return {
		files: [
			{
				path: path.join(
					process.env.XDG_CONFIG_HOME || path.join(ctx.home, ".config"),
					"opencode",
					"opencode.json",
				),
				format: "json",
				// `agent` is owned at top level only so the validator allows the nested
				// `agent.*.permission` rewrite; the merge touches nothing else under it.
				owned: ["permission", "agent"],
				next: { permission: permissionBlock(p) },
				merge: openCodePermissionsMerge,
			},
		],
		unsupported: [],
	};
}
