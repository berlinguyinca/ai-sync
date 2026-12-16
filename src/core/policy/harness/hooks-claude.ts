import * as path from "node:path";
import { hooksFor } from "../hooks.js";
import { mergeJson, parseJsonObject } from "../merge-json.js";
import type { HookDef, HookEvent, Policy } from "../schema.js";
import type { HarnessRender, RenderCtx } from "../write.js";
import { isPlainObject, type PlainObject, WriteError } from "../write-errors.js";

/**
 * Claude renderer for abstract hooks (spec §The policy source — Hooks).
 *
 * Every generated hook object carries `_aiSync: "hook:<id>"`; only objects with that prefix are
 * owned. The deny-floor hook (`_aiSync: "deny-floor"`, claude.ts) and every unmarked user or
 * plugin hook are left untouched, in either application order. Claude Code 2.1.x loads settings
 * with an unknown key on a hook object without complaint (checked with `claude --settings`), so
 * the marker approach is used rather than command-identity tracking.
 */

/** Inverse of the importer's EVENT_MAP in hooks.ts. */
export const CLAUDE_EVENT: Readonly<Record<HookEvent, string>> = {
	session_start: "SessionStart",
	pre_tool: "PreToolUse",
	post_tool: "PostToolUse",
	stop: "Stop",
	user_prompt: "UserPromptSubmit",
};

const MARKER_PREFIX = "hook:";
const DENY_FLOOR_MARKER = "deny-floor";
const HOME_TOKEN = "{{HOME}}";

const isMine = (h: unknown): boolean =>
	isPlainObject(h) && typeof h._aiSync === "string" && h._aiSync.startsWith(MARKER_PREFIX);
const isDenyFloor = (g: unknown): boolean =>
	isPlainObject(g) &&
	Array.isArray(g.hooks) &&
	g.hooks.some((h: unknown) => isPlainObject(h) && h._aiSync === DENY_FLOOR_MARKER);

export function groupFor(h: HookDef, home: string): PlainObject {
	// Plain substitution (function replacer: `$` in home is not a replacement pattern).
	const command = h.command.replaceAll(HOME_TOKEN, () => home);
	return {
		...(h.matcher === undefined ? {} : { matcher: h.matcher }),
		hooks: [{ type: "command", command, _aiSync: `${MARKER_PREFIX}${h.id}` }],
	};
}

/** Existing groups minus our hook objects; groups we empty are dropped, all others kept. */
function withoutMine(event: string, existing: unknown): unknown[] {
	if (existing === undefined) return [];
	if (!Array.isArray(existing)) throw new WriteError(`hooks.${event} is not an array`);
	const out: unknown[] = [];
	for (const group of existing) {
		if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
			out.push(group);
			continue;
		}
		const kept = group.hooks.filter((h: unknown) => !isMine(h));
		if (kept.length === group.hooks.length) out.push(group);
		else if (kept.length > 0) out.push({ ...group, hooks: kept });
	}
	return out;
}

function assertGenerated(next: unknown): Record<string, unknown[]> {
	if (!isPlainObject(next) || !isPlainObject(next.hooks)) {
		throw new WriteError("next.hooks must be an object");
	}
	const out: Record<string, unknown[]> = {};
	for (const [event, groups] of Object.entries(next.hooks)) {
		if (!Array.isArray(groups)) throw new WriteError(`next.hooks.${event} is not an array`);
		out[event] = groups;
	}
	return out;
}

/**
 * Custom `writeOwned` merge: replaces our marked hook objects per event, keeping everything
 * else. Deny-floor groups stay last so claude.ts's merge (which also puts them last) is a fixed
 * point: applying the two renderers in any order converges on the same file.
 */
export function claudeHooksMerge(current: string | null, next: unknown): string {
	const generated = assertGenerated(next);
	const blank = current === null || current.trim() === "";
	const existing: PlainObject = blank ? {} : parseJsonObject(current, "existing file");
	const rawHooks = existing.hooks;
	if (rawHooks !== undefined && !isPlainObject(rawHooks)) {
		throw new WriteError("hooks is not an object; refusing to overwrite");
	}
	const hooks: PlainObject = rawHooks ?? {};
	const merged: PlainObject = { ...hooks };
	for (const event of new Set([...Object.keys(hooks), ...Object.keys(generated)])) {
		const kept = withoutMine(event, hooks[event]);
		const all = [...kept.filter((g) => !isDenyFloor(g)), ...(generated[event] ?? [])];
		all.push(...kept.filter(isDenyFloor));
		const wasEmptyList = Array.isArray(hooks[event]) && hooks[event].length === 0;
		if (all.length > 0 || wasEmptyList) merged[event] = all;
		else delete merged[event];
	}
	if (rawHooks === undefined && Object.keys(merged).length === 0)
		return blank ? "" : (current ?? "");
	return mergeJson(current, { hooks: merged }, ["hooks"]);
}

/** Render machine-active abstract hooks (for claude) into `settings.json`. */
export function renderClaudeHooks(p: Policy, ctx: RenderCtx): HarnessRender {
	const byEvent: Record<string, unknown[]> = {};
	for (const h of hooksFor(p, ctx.machine)) {
		if (!h.harnesses.includes("all") && !h.harnesses.includes("claude")) continue;
		const event = CLAUDE_EVENT[h.event];
		byEvent[event] = [...(byEvent[event] ?? []), groupFor(h, ctx.home)];
	}
	return {
		files: [
			{
				path: path.join(ctx.home, ".claude", "settings.json"),
				format: "json",
				owned: ["hooks"],
				next: { hooks: byEvent },
				merge: claudeHooksMerge,
			},
		],
		unsupported: [],
	};
}
