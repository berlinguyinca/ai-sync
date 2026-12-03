import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importMcp } from "../../../src/core/policy/mcp.js";
import { McpServer } from "../../../src/core/policy/schema.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const NOW = new Date("2026-12-01T00:00:00Z");
const KEY = "ctx7sk-0123456789abcdef-REALSECRET";
let fx: SyncFixture;

beforeEach(async () => {
	fx = await createSyncFixture();
});
afterEach(async () => {
	await fx.cleanup();
});

async function put(rel: string[], content: unknown): Promise<void> {
	const file = path.join(fx.home, ...rel);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
}

const claude = (mcpServers: unknown) => put([".claude.json"], { mcpServers });
const opencode = (mcp: unknown) => put([".config", "opencode", "opencode.json"], { mcp });
const codex = (toml: string) => put([".codex", "config.toml"], toml);
const pi = (mcpServers: unknown) => put([".pi", "agent", "mcp.json"], { mcpServers });
const run = () => importMcp(fx.home, { now: NOW });

describe("importMcp", () => {
	it("returns nothing when no harness config exists", async () => {
		expect(await run()).toEqual({ servers: [], inlineSecrets: [], conflicts: [], unmapped: [] });
	});

	it("lists a server defined in Claude and Codex once", async () => {
		await claude({ fetch: { command: "uvx", args: ["mcp-server-fetch"] } });
		await codex('[mcp_servers.fetch]\ncommand = "uvx"\nargs = ["mcp-server-fetch"]\n');
		const r = await run();
		expect(r.servers).toHaveLength(1);
		expect(r.servers[0]?.provenance.source).toBe("import:claude");
		expect(r.conflicts).toEqual([]);
		for (const s of r.servers) expect(() => McpServer.parse(s)).not.toThrow();
	});

	it("de-duplicates the same server registered under two names and unions env names", async () => {
		await claude({ a: { command: "npx", args: ["-y", "x"], env: { TOKEN_A: "${TOKEN_A}" } } });
		await pi({ b: { command: "npx", args: ["-y", "x"], env: { OTHER: "${OTHER}" } } });
		const r = await run();
		expect(r.servers).toHaveLength(1);
		expect(r.servers[0]?.env).toEqual(["OTHER", "TOKEN_A"]);
		expect(r.conflicts).toEqual([]);
	});

	it("reports same name with different commands as a conflict and keeps the first", async () => {
		await claude({ db: { command: "node", args: ["a.js"] } });
		await codex('[mcp_servers.db]\ncommand = "python"\nargs = ["b.py"]\n');
		const r = await run();
		expect(r.servers).toHaveLength(1);
		expect(r.servers[0]?.command).toBe("node");
		expect(r.conflicts).toHaveLength(1);
		expect(r.conflicts[0]).toContain("db");
		expect(r.conflicts[0]).toContain("claude");
		expect(r.conflicts[0]).toContain("codex");
	});

	it("keeps an inline OpenCode key out of the result and lists it in inlineSecrets", async () => {
		await opencode({
			context7: {
				type: "remote",
				url: "https://mcp.context7.com/mcp",
				headers: { CONTEXT7_API_KEY: KEY },
			},
			local: { type: "local", command: ["npx", "-y", "srv"], environment: { API_KEY: KEY } },
		});
		const r = await run();
		expect(JSON.stringify(r)).not.toContain(KEY);
		expect(r.inlineSecrets).toEqual(
			expect.arrayContaining([
				{
					server: "context7",
					key: "header:CONTEXT7_API_KEY",
					source: ".config/opencode/opencode.json",
				},
				{ server: "local", key: "API_KEY", source: ".config/opencode/opencode.json" },
			]),
		);
		const local = r.servers.find((s) => s.id === "local");
		expect(local?.env).toEqual(["API_KEY"]);
		expect(local?.args).toEqual(["-y", "srv"]);
		expect(r.unmapped.join("\n")).toContain("header CONTEXT7_API_KEY not mapped");
	});

	it("treats variable references as names, not secrets", async () => {
		await opencode({
			a: { type: "local", command: ["x"], environment: { TOK: "{env:TOK}" } },
			b: {
				type: "remote",
				url: "https://h.example/mcp",
				headers: { Authorization: "Bearer ${B_TOK}" },
			},
		});
		const r = await run();
		expect(r.inlineSecrets).toEqual([]);
		expect(r.servers.find((s) => s.id === "a")?.env).toEqual(["TOK"]);
		expect(r.servers.find((s) => s.id === "b")?.env).toEqual(["B_TOK"]);
	});

	it("replaces secret-looking CLI args with a placeholder and reports them", async () => {
		await claude({
			s: {
				command: "srv",
				args: ["--api-key", KEY, "--token=" + KEY, "--verbose", "--auth", "${AUTH}"],
			},
		});
		const r = await run();
		expect(JSON.stringify(r)).not.toContain(KEY);
		const s = r.servers[0];
		expect(s?.args).toEqual([
			"--api-key",
			"${MCP_S_API_KEY}",
			"--token=${MCP_S_TOKEN}",
			"--verbose",
			"--auth",
			"${AUTH}",
		]);
		expect(s?.env).toEqual(["MCP_S_API_KEY", "MCP_S_TOKEN"]);
		expect(r.inlineSecrets.map((x) => x.key)).toEqual(["api-key", "token"]);
	});

	it("dedupes servers whose only difference is the inline secret value", async () => {
		await claude({ s: { command: "srv", args: ["--api-key", "one"] } });
		await pi({ t: { command: "srv", args: ["--api-key", "two"] } });
		const r = await run();
		expect(r.servers).toHaveLength(1);
		expect(r.conflicts).toEqual([]);
	});

	it("strips credentials from URLs and secret query parameters", async () => {
		await claude({
			a: { type: "http", url: `https://user:${KEY}@h.example/mcp?apiKey=${KEY}&x=1` },
		});
		const r = await run();
		expect(JSON.stringify(r)).not.toContain(KEY);
		expect(r.servers[0]?.url).toBe("https://h.example/mcp?x=1");
		expect(r.inlineSecrets.map((x) => x.key).sort()).toEqual(["url:apiKey", "url:userinfo"]);
	});

	it("maps Codex url servers, bearer and env_var names, and http headers", async () => {
		await codex(
			[
				"[mcp_servers.remote]",
				'url = "https://r.example/mcp"',
				'bearer_token_env_var = "R_TOKEN"',
				'env_vars = ["EXTRA_VAR"]',
				"[mcp_servers.remote.env_http_headers]",
				'X-Org = "ORG_ID"',
				"[mcp_servers.remote.http_headers]",
				`X-Static = "${KEY}"`,
				"",
			].join("\n"),
		);
		const r = await run();
		expect(JSON.stringify(r)).not.toContain(KEY);
		expect(r.servers[0]?.transport).toBe("http");
		expect(r.servers[0]?.env).toEqual(["EXTRA_VAR", "ORG_ID", "R_TOKEN"]);
		expect(r.inlineSecrets[0]?.key).toBe("header:X-Static");
	});

	it("maps sse and http transports and rewrites home paths", async () => {
		await claude({
			ev: { type: "sse", url: "https://e.example/sse" },
			loc: { command: `${fx.home}/bin/srv`, args: [`${fx.home}/data`] },
		});
		const r = await run();
		expect(r.servers.find((s) => s.id === "ev")?.transport).toBe("sse");
		const loc = r.servers.find((s) => s.id === "loc");
		expect(loc?.command).toBe("{{HOME}}/bin/srv");
		expect(loc?.args).toEqual(["{{HOME}}/data"]);
	});

	it("reports unmappable entries instead of dropping them silently", async () => {
		await claude({
			weird: { type: "websocket", url: "ws://x" },
			bad: "nope",
			nocmd: { type: "stdio" },
			"bad env": { command: "x", env: { "lower-case": "v" } },
		});
		await opencode({
			off: { type: "local", command: ["x"], enabled: false },
			w: { type: "wasm" },
			n: 1,
		});
		const r = await run();
		const text = r.unmapped.join("\n");
		expect(text).toContain("claude:weird: unsupported transport websocket");
		expect(text).toContain("claude:bad: not an object");
		expect(text).toContain("claude:nocmd: stdio requires command");
		expect(text).toContain("env name lower-case is not a valid variable name");
		expect(text).toContain("opencode:off: disabled in source");
		expect(text).toContain("opencode:w: unsupported type wasm");
		expect(text).toContain("opencode:n: not an object");
	});

	it("reports malformed config files and non-object server tables", async () => {
		await put([".claude.json"], "{not json");
		await codex("not = [valid");
		await put([".config", "opencode", "opencode.json"], "[]");
		await pi("oops");
		const r = await run();
		expect(r.servers).toEqual([]);
		expect(r.unmapped).toHaveLength(4);
		expect(r.unmapped.join("\n")).toContain("opencode.json: not an object");
		expect(r.unmapped.join("\n")).toContain("agent/mcp.json: not an object");
	});

	it("slugifies server names into valid ids", async () => {
		await claude({ "My Server!": { command: "a" }, "!!!": { command: "b" } });
		const r = await run();
		expect(r.servers[0]?.id).toBe("my-server");
		expect(r.servers[1]?.id).toMatch(/^server-[0-9a-f]{8}$/);
	});
});
