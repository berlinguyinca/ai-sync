import * as path from "node:path";
import type { HarnessId, McpServer, Policy, Unsupported } from "../schema.js";
import type { HarnessRender, RenderCtx } from "../write.js";
import { keepLocalServers } from "./mcp-local.js";

/**
 * MCP renderers for the JSON-config harnesses (Claude, OpenCode).
 * Spec: docs/specs/2026-11-30-cross-harness-policy-design.md (§The policy source, MCP servers).
 *
 * Secret VALUES never reach a synced file: env names render as variable references that the
 * harness expands at launch from the user's environment. Claude expands `${NAME}`; OpenCode
 * expands `{env:NAME}` (a literal `${NAME}` would reach the server unexpanded there).
 * Each renderer owns one top-level key (`mcpServers` / `mcp`) and replaces it whole.
 */

type Json = Record<string, unknown>;
export type Ref = (name: string) => string;

export const claudeRef: Ref = (n) => `\${${n}}`;
export const openCodeRef: Ref = (n) => `{env:${n}}`;

const refs = (names: string[], ref: Ref): Json => Object.fromEntries(names.map((n) => [n, ref(n)]));

/** Env names on a url server have nowhere to go (the model has no headers): report, never drop silently. */
export function urlEnvIssue(harness: HarnessId, s: McpServer): Unsupported[] {
	if (s.transport === "stdio" || s.env.length === 0) return [];
	return [
		{
			harness,
			id: s.id,
			reason: `env ${s.env.join(", ")} not rendered: ${s.transport} servers have no env`,
		},
	];
}

export function toClaude(s: McpServer): Json {
	if (s.transport !== "stdio") return { type: s.transport, url: s.url };
	return {
		type: "stdio",
		command: s.command,
		...(s.args && s.args.length > 0 ? { args: s.args } : {}),
		...(s.env.length > 0 ? { env: refs(s.env, claudeRef) } : {}),
	};
}

function toOpenCode(s: McpServer): Json {
	// OpenCode's "remote" type negotiates streamable HTTP and falls back to SSE.
	if (s.transport !== "stdio") return { type: "remote", url: s.url };
	return {
		type: "local",
		command: [s.command, ...(s.args ?? [])],
		...(s.env.length > 0 ? { environment: refs(s.env, openCodeRef) } : {}),
	};
}

function render(
	harness: HarnessId,
	file: string,
	key: string,
	p: Policy,
	ctx: RenderCtx,
	convert: (s: McpServer) => Json,
): HarnessRender {
	const servers = p.mcp;
	if (servers.length === 0) return { files: [], unsupported: [] };
	return {
		files: [
			{
				path: file,
				format: "json",
				owned: [key],
				next: {
					[key]: keepLocalServers(
						p,
						ctx,
						file,
						key,
						"json",
						Object.fromEntries(servers.map((s) => [s.id, convert(s)])),
					),
				},
			},
		],
		unsupported: servers.flatMap((s) => urlEnvIssue(harness, s)),
	};
}

/** `mcpServers` in `~/.claude.json` (user scope). */
export function renderClaudeMcp(p: Policy, ctx: RenderCtx): HarnessRender {
	return render("claude", path.join(ctx.home, ".claude.json"), "mcpServers", p, ctx, toClaude);
}

/** `mcp` in `opencode.json`; coexists with the permission renderer's `permission`/`agent` keys. */
export function renderOpenCodeMcp(p: Policy, ctx: RenderCtx): HarnessRender {
	const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(ctx.home, ".config"), "opencode");
	return render("opencode", path.join(dir, "opencode.json"), "mcp", p, ctx, toOpenCode);
}
