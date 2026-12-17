import * as fs from "node:fs";
import * as path from "node:path";
import { getCodexConfigDir, getPiConfigDir } from "../../../platform/paths.js";
import type { McpServer, Policy, Unsupported } from "../schema.js";
import type { HarnessRender, RenderCtx } from "../write.js";
import { toClaude, urlEnvIssue } from "./mcp-json.js";
import { keepLocalServers } from "./mcp-local.js";

/**
 * MCP renderers for Codex (`[mcp_servers.<id>]` in config.toml) and Pi.
 * Spec: docs/specs/2026-11-30-cross-harness-policy-design.md (§The policy source, MCP servers).
 *
 * Env NAMES only: Codex forwards them via `env_vars` from the user's environment, so secret
 * values never reach a synced file. The renderer owns `mcp_servers` whole; the Codex permissions
 * renderer steps aside for that key whenever this one has servers to write (see codex.ts).
 */

type Json = Record<string, unknown>;

/** Codex speaks stdio and streamable HTTP only. */
export function codexMcpServers(p: Policy): { servers: Json; unsupported: Unsupported[] } {
	const servers: Json = {};
	const unsupported: Unsupported[] = [];
	for (const s of p.mcp) {
		if (s.transport === "sse") {
			unsupported.push({
				harness: "codex",
				id: s.id,
				reason: "codex: sse transport not supported",
			});
			continue;
		}
		unsupported.push(...urlEnvIssue("codex", s));
		servers[s.id] =
			s.transport === "stdio"
				? {
						command: s.command,
						...(s.args && s.args.length > 0 ? { args: s.args } : {}),
						...(s.env.length > 0 ? { env_vars: s.env } : {}),
					}
				: { url: s.url };
	}
	return { servers, unsupported };
}

export function renderCodexMcp(p: Policy, ctx?: RenderCtx): HarnessRender {
	const { servers, unsupported } = codexMcpServers(p);
	if (Object.keys(servers).length === 0) return { files: [], unsupported };
	const file = path.join(getCodexConfigDir(), "config.toml");
	return {
		files: [
			{
				path: file,
				format: "toml",
				owned: ["mcp_servers"],
				next: { mcp_servers: keepLocalServers(p, ctx, file, "mcp_servers", "toml", servers) },
			},
		],
		unsupported,
	};
}

/** Pi has no built-in MCP host; an MCP adapter extension reads `<piDir>/mcp.json`. */
function piSupportsMcp(dir: string): boolean {
	if (fs.existsSync(path.join(dir, "mcp.json"))) return true;
	try {
		return fs
			.readdirSync(path.join(dir, "extensions"))
			.some((n) => /mcp/i.test(n) && !n.startsWith("ai-sync-"));
	} catch {
		return false;
	}
}

const piServer = (s: McpServer): Json => {
	const { type: _type, ...rest } = toClaude(s);
	return rest;
};

export function renderPiMcp(p: Policy, ctx?: RenderCtx): HarnessRender {
	if (p.mcp.length === 0) return { files: [], unsupported: [] };
	const dir = getPiConfigDir();
	if (!piSupportsMcp(dir)) {
		return {
			files: [],
			unsupported: p.mcp.map((s) => ({
				harness: "pi" as const,
				id: s.id,
				reason: "pi: no MCP host (no mcp.json or MCP extension found)",
			})),
		};
	}
	const file = path.join(dir, "mcp.json");
	return {
		files: [
			{
				path: file,
				format: "json",
				owned: ["mcpServers"],
				next: {
					mcpServers: keepLocalServers(
						p,
						ctx,
						file,
						"mcpServers",
						"json",
						Object.fromEntries(p.mcp.map((s) => [s.id, piServer(s)])),
					),
				},
			},
		],
		unsupported: p.mcp.flatMap((s) => urlEnvIssue("pi", s)),
	};
}
