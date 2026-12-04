import * as path from "node:path";
import { mergeJson, parseJsonObject } from "../merge-json.js";
import { resolveAllow } from "../permissions.js";
import type { FloorRule, Policy } from "../schema.js";
import type { HarnessRender, RenderCtx } from "../write.js";
import { isPlainObject, type PlainObject, WriteError } from "../write-errors.js";

/**
 * Claude renderer for permissions.
 * Spec: docs/specs/2026-11-30-cross-harness-policy-design.md (§Calls — Claude posture).
 * Claude runs in its non-prompting, non-classifying mode with the floor enforced by deny
 * rules plus a PreToolUse hook (`ai-sync hook deny-floor`, a separate child).
 */

/** Claude's non-prompting, non-classifying permission mode. */
export const CLAUDE_NON_PROMPTING_MODE = "bypassPermissions";

const HOOK_COMMAND = "ai-sync hook deny-floor";
const HOOK_MARKER = "deny-floor";
const OWN_FLOOR_HOOK = /^ai-sync\s+hook\s+deny-floor\b/;

/**
 * Floor kind -> Claude deny patterns. Entries without `:*` match exactly; `:*` is a
 * prefix match; `*` is a glob (so no `/*` entries: they would also deny `rm -rf /tmp/x`).
 * Rules are kind-templated: a rule's own `pattern` text is documentation only. These are a first line only: the PreToolUse hook runs
 * the full matcher (wrappers, subshells, ssh) that deny patterns cannot express.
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
	].map((c) => `Bash(${c})`),
	"force-push-main": ["main", "master"].flatMap((b) => [
		`Bash(git push --force origin ${b}:*)`,
		`Bash(git push -f origin ${b}:*)`,
		`Bash(git push --force-with-lease origin ${b}:*)`,
		`Bash(git push origin +${b}:*)`,
		`Bash(git push origin --delete ${b}:*)`,
	]),
	"ssh-destructive": ["Bash(ssh *zfs destroy*)", "Bash(ssh *sudo rm*)"],
};

/** Deny patterns for one floor rule (see DENY_BY_KIND). */
export function toClaudeDeny(rule: FloorRule): string[] {
	return [...DENY_BY_KIND[rule.kind]];
}

interface DenyHookGroup extends PlainObject {
	matcher: string;
	hooks: PlainObject[];
}

function denyHookGroup(): DenyHookGroup {
	return {
		matcher: "Bash",
		hooks: [{ type: "command", command: HOOK_COMMAND, _aiSync: HOOK_MARKER }],
	};
}

function isOwnDenyHook(h: unknown): boolean {
	if (!isPlainObject(h)) return false;
	if (h._aiSync === HOOK_MARKER) return true;
	return typeof h.command === "string" && OWN_FLOOR_HOOK.test(h.command.trim());
}

/** Existing PreToolUse groups minus our hook; other hooks (even in the same group) survive. */
function foreignPreToolUse(existing: unknown): unknown[] {
	if (existing === undefined) return [];
	if (!Array.isArray(existing)) throw new WriteError("hooks.PreToolUse is not an array");
	const out: unknown[] = [];
	for (const group of existing) {
		if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
			out.push(group);
			continue;
		}
		const kept = group.hooks.filter((h: unknown) => !isOwnDenyHook(h));
		if (kept.length === group.hooks.length) out.push(group);
		else if (kept.length > 0) out.push({ ...group, hooks: kept });
	}
	return out;
}

function objectAt(root: PlainObject, key: string): PlainObject {
	const v = root[key];
	if (v === undefined) return {};
	if (!isPlainObject(v)) throw new WriteError(`${key} is not an object; refusing to overwrite`);
	return v;
}

/**
 * Custom `writeOwned` merge: replaces `permissions.{defaultMode,allow,deny,ask}` and our
 * `hooks.PreToolUse` entry, keeping every other permissions key and every other hook.
 */
export function claudeSettingsMerge(current: string | null, next: unknown): string {
	if (!isPlainObject(next)) throw new WriteError("next must be an object");
	const existing: PlainObject =
		current === null || current.trim() === "" ? {} : parseJsonObject(current, "existing file");
	const permissions = { ...objectAt(existing, "permissions"), ...objectAt(next, "permissions") };
	const hooks = objectAt(existing, "hooks");
	const mergedHooks = {
		...hooks,
		PreToolUse: [...foreignPreToolUse(hooks.PreToolUse), denyHookGroup()],
	};
	return mergeJson(current, { permissions, hooks: mergedHooks }, ["permissions", "hooks"]);
}

/** Render the Claude `permissions` block and the deny-floor hook for `settings.json`. */
export function renderClaudePermissions(p: Policy, ctx: RenderCtx): HarnessRender {
	const deny = [...new Set(p.permissions.denyFloor.flatMap(toClaudeDeny))];
	return {
		files: [
			{
				path: path.join(ctx.home, ".claude", "settings.json"),
				format: "json",
				owned: ["permissions", "hooks"],
				next: {
					permissions: {
						defaultMode: CLAUDE_NON_PROMPTING_MODE,
						allow: resolveAllow(p.permissions),
						deny,
						ask: [],
					},
					hooks: { PreToolUse: [denyHookGroup()] },
				},
				merge: claudeSettingsMerge,
			},
		],
		unsupported: [],
	};
}
