import * as path from "node:path";
import { getCodexConfigDir } from "../../../platform/paths.js";
import { hooksFor } from "../hooks.js";
import type { HookEvent, Policy } from "../schema.js";
import type { HarnessRender, RenderCtx } from "../write.js";
import { claudeHooksMerge, groupFor } from "./hooks-claude.js";

/**
 * Codex renderer for abstract hooks (spec §The policy source — Hooks).
 *
 * Source of truth: codex-cli 0.177.4. `codex app-server` `hooks/list` was run against a CODEX_HOME
 * holding a hooks.json with all five events below and `_aiSync` keys on some hook objects: every
 * hook loaded (eventName sessionStart/preToolUse/postToolUse/userPromptSubmit/stop), marked or
 * not, so Codex tolerates the unknown `_aiSync` key and the same ownership marker as Claude is
 * used (`_aiSync: "hook:<id>"`; unmarked user hooks are never touched). The file shape
 * (`{ hooks: { <Event>: [{ matcher?, hooks: [{ type: "command", command }] }] } }`) is identical
 * to Claude's, so the Claude merge is reused as is.
 *
 * Caveat: Codex marks each hook `trustStatus: "untrusted"` until the user reviews it (state is
 * keyed `hooks.json:<event>:<group>:<hook>` in config.toml `[hooks.state]`); ai-sync cannot and
 * does not grant trust, so rendered hooks run only after the user approves them in Codex.
 */

/** Policy event to Codex hook event name. Partial so a gap is reported, never silently dropped. */
export const CODEX_EVENT: Partial<Record<HookEvent, string>> = {
	session_start: "SessionStart",
	pre_tool: "PreToolUse",
	post_tool: "PostToolUse",
	stop: "Stop",
	user_prompt: "UserPromptSubmit",
};

/** Render machine-active abstract hooks (for codex) into `<CODEX_HOME>/hooks.json`. */
export function renderCodexHooks(p: Policy, ctx: RenderCtx): HarnessRender {
	const byEvent: Record<string, unknown[]> = {};
	const unsupported: HarnessRender["unsupported"] = [];
	for (const h of hooksFor(p, ctx.machine)) {
		if (!h.harnesses.includes("all") && !h.harnesses.includes("codex")) continue;
		const event = CODEX_EVENT[h.event];
		if (event === undefined) {
			unsupported.push({
				harness: "codex",
				id: h.id,
				reason: `event "${String(h.event)}" has no Codex hook event`,
			});
			continue;
		}
		byEvent[event] = [...(byEvent[event] ?? []), groupFor(h, ctx.home)];
	}
	return {
		files: [
			{
				path: path.join(getCodexConfigDir(), "hooks.json"),
				format: "json",
				owned: ["hooks"],
				next: { hooks: byEvent },
				merge: claudeHooksMerge,
			},
		],
		unsupported,
	};
}
