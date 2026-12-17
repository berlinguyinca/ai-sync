import type { DiffItem } from "../diff.js";
import type { HarnessId, Policy } from "../schema.js";
import { type HarnessRender, planOwned, type RenderCtx } from "../write.js";
import { renderClaudePermissions } from "./claude.js";
import { renderCodexPermissions } from "./codex.js";
import { renderClaudeHooks } from "./hooks-claude.js";
import { renderCodexHooks } from "./hooks-codex.js";
import { renderOpenCodeHooks } from "./hooks-opencode.js";
import { renderPiHooks } from "./hooks-pi.js";
import { renderClaudeMcp, renderOpenCodeMcp } from "./mcp-json.js";
import { renderCodexMcp, renderPiMcp } from "./mcp-toml.js";
import { renderOpenCodePermissions } from "./opencode.js";
import { renderPiDenyFloor } from "./pi.js";

export type Renderer = (p: Policy, ctx: RenderCtx) => HarnessRender;

/** Every harness has at least one renderer; MCP, skills and hooks renderers add to these lists. */
export const HARNESS_RENDERERS: Record<HarnessId, Renderer[]> = {
	claude: [renderClaudePermissions, renderClaudeMcp, renderClaudeHooks],
	codex: [renderCodexPermissions, renderCodexMcp, renderCodexHooks],
	pi: [(p) => renderPiDenyFloor(p), renderPiMcp, renderPiHooks],
	opencode: [renderOpenCodePermissions, renderOpenCodeMcp, renderOpenCodeHooks],
};

/** Runs every renderer of `harness` and concatenates their files and unsupported items. */
export function renderHarness(h: HarnessId, p: Policy, ctx: RenderCtx): HarnessRender {
	const out: HarnessRender = { files: [], unsupported: [] };
	for (const render of HARNESS_RENDERERS[h]) {
		const r = render(p, ctx);
		out.files.push(...r.files);
		out.unsupported.push(...r.unsupported);
	}
	return out;
}

/**
 * Synthetic `floor-enforced` item: `in-sync` when every rendered file already matches disk,
 * otherwise `differs` with the offending file names. Never `unsupported`: a harness whose
 * enforcement cannot be confirmed is reported as differing, not clean.
 */
export async function floorEnforcement(h: HarnessId, r: HarnessRender): Promise<DiffItem> {
	const base = { harness: h, path: "floor-enforced" };
	const differing: string[] = [];
	for (const { path: file, ...rest } of r.files) {
		try {
			if ((await planOwned({ ...rest, file })).changed) differing.push(file);
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			differing.push(`${file} (${why})`);
		}
	}
	if (differing.length === 0) {
		if (r.unsupported.length === 0) return { ...base, status: "in-sync" };
		const ids = r.unsupported.map((u) => u.id).join(", ");
		return { ...base, status: "in-sync", reason: `partial floor, not enforceable here: ${ids}` };
	}
	return { ...base, status: "differs", reason: `not enforced: ${differing.join(", ")}` };
}
