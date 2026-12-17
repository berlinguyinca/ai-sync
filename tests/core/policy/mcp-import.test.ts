import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importMcp } from "../../../src/core/policy/mcp.js";
import { McpServer } from "../../../src/core/policy/schema.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const NOW = new Date("2026-12-01T00:00:00Z");
const KEY = "ctx7sk-0123456789abcdef-REALSECRET";
let fx: SyncFixture;

const ENV_KEYS = ["CODEX_HOME", "XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
	fx = await createSyncFixture();
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	process.env.CODEX_HOME = path.join(fx.home, ".codex");
	process.env.XDG_CONFIG_HOME = path.join(fx.home, ".config");
	process.env.PI_CODING_AGENT_DIR = path.join(fx.home, ".pi", "agent");
});
afterEach(async () => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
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
const ref = (n: string): string => ["$", "{", n, "}"].join("");
const run = () => importMcp(fx.home, { now: NOW });

describe("importMcp", () => {
	it("returns nothing when no harness config exists", async () => {
		expect(await run()).toEqual({
			servers: [],
			inlineSecrets: [],
			conflicts: [],
			unmapped: [],
			harnessesOf: {},
		});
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
		await claude({ a: { command: "npx", args: ["-y", "x"], env: { TOKEN_A: ref("TOKEN_A") } } });
		await pi({ b: { command: "npx", args: ["-y", "x"], env: { OTHER: ref("OTHER") } } });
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
					key: "header:HEADER0",
					source: ".config/opencode/opencode.json",
				},
				{ server: "local", key: "API_KEY", source: ".config/opencode/opencode.json" },
			]),
		);
		const local = r.servers.find((s) => s.id === "local");
		expect(local?.env).toEqual(["API_KEY"]);
		expect(local?.args).toEqual(["-y", "srv"]);
		expect(r.unmapped.join("\n")).toContain("header HEADER0 not mapped");
	});

	it("treats variable references as names, not secrets", async () => {
		await opencode({
			a: { type: "local", command: ["x"], environment: { TOK: "{env:TOK}" } },
			b: {
				type: "remote",
				url: "https://h.example/mcp",
				headers: { Authorization: `Bearer ${ref("B_TOK")}` },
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
				args: ["--api-key", KEY, `--token=${KEY}`, "--verbose", "--auth", ref("AUTH")],
			},
		});
		const r = await run();
		expect(JSON.stringify(r)).not.toContain(KEY);
		const s = r.servers[0];
		expect(s?.args).toEqual([
			"--api-key",
			ref("MCP_S_API_KEY"),
			`--token=${ref("MCP_S_TOKEN")}`,
			"--verbose",
			"--auth",
			ref("AUTH"),
		]);
		expect(s?.env).toEqual(["AUTH", "MCP_S_API_KEY", "MCP_S_TOKEN"]);
		expect(r.inlineSecrets.map((x) => x.key)).toEqual(["api-key", "token"]);
	});

	it("dedupes servers whose only difference is the inline secret value", async () => {
		await claude({ s: { command: "srv", args: ["--api-key", "one"] } });
		await pi({ t: { command: "srv", args: ["--api-key", "two"] } });
		const r = await run();
		expect(r.servers).toHaveLength(1);
		expect(r.conflicts).toEqual([]);
		expect(r.servers[0]?.env).toEqual(["MCP_S_API_KEY"]);
		expect(r.inlineSecrets).toEqual([
			{ server: "s", key: "api-key", source: ".claude.json" },
			{ server: "s", key: "api-key", source: ".pi/agent/mcp.json" },
		]);
	});

	it("strips credentials from URLs and secret query parameters", async () => {
		await claude({
			a: { type: "http", url: `https://user:${KEY}@h.example/mcp?apiKey=${KEY}&x=1` },
		});
		const r = await run();
		expect(JSON.stringify(r)).not.toContain(KEY);
		expect(r.servers[0]?.url).toBe("https://h.example/mcp");
		expect(r.inlineSecrets.map((x) => x.key).sort()).toEqual([
			"url:apiKey",
			"url:userinfo",
			"url:x",
		]);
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
		expect(r.inlineSecrets[0]?.key).toBe("header:HEADER0");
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
		expect(text).toContain("env name ENTRY0 is not a valid variable name");
		expect(text).not.toContain("lower-case");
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

	it("scrubs secrets in docker -e, --env=, --header and bare token args", async () => {
		await claude({
			d: {
				command: "docker",
				args: [
					"run",
					"-e",
					`API_TOKEN=${KEY}`,
					`--env=DB_PASSWORD=${KEY}`,
					"-e",
					"LOG_LEVEL=debug",
					"--header",
					`Authorization: Bearer ${KEY}`,
					"-H",
					`X-Api-Key: ${KEY}`,
					KEY,
					"img:latest",
				],
			},
		});
		const r = await run();
		expect(JSON.stringify(r)).not.toContain(KEY);
		const args = r.servers[0]?.args ?? [];
		expect(args).toContain(`API_TOKEN=${ref("MCP_D_API_TOKEN")}`);
		expect(args).toContain(`--env=DB_PASSWORD=${ref("MCP_D_DB_PASSWORD")}`);
		expect(args).toContain("LOG_LEVEL=debug");
		expect(args).toContain(`Authorization: Bearer ${ref("MCP_D_AUTHORIZATION")}`);
		expect(args).toContain("img:latest");
		expect(r.servers[0]?.env).toEqual(
			expect.arrayContaining(["MCP_D_API_TOKEN", "MCP_D_DB_PASSWORD", "MCP_D_AUTHORIZATION"]),
		);
		expect(r.inlineSecrets.length).toBeGreaterThanOrEqual(5);
	});

	it("scrubs URLs passed as args and path tokens, query values and fragments", async () => {
		await claude({
			p: {
				command: "mcp-remote",
				args: [`https://u:${KEY}@h.example/a?sig=${KEY}#token=${KEY}`],
			},
			q: {
				type: "http",
				url: `https://h.example/v1/${KEY}/mcp?sig=${KEY}&k=${ref("K")}#frag-${KEY}`,
			},
		});
		const r = await run();
		expect(JSON.stringify(r)).not.toContain(KEY);
		expect(r.servers.find((s) => s.id === "p")?.args).toEqual(["https://h.example/a"]);
		const q = r.servers.find((s) => s.id === "q");
		expect(q?.url).toBe(`https://h.example/v1/${ref("MCP_Q_URL_TOKEN")}/mcp?k=${ref("K")}`);
		expect(q?.env).toEqual(["K", "MCP_Q_URL_TOKEN"]);
		expect(r.inlineSecrets.map((x) => x.key)).toEqual(
			expect.arrayContaining(["url:path", "url:sig", "url:fragment", "url:userinfo"]),
		);
	});

	it("skips a server with an unparseable url without echoing it", async () => {
		await claude({ bad: { type: "http", url: `not a url ${KEY}` } });
		const r = await run();
		expect(r.servers).toEqual([]);
		expect(r.unmapped).toContain(".claude.json:bad: unparseable url");
		expect(JSON.stringify(r)).not.toContain(KEY);
	});

	it("never echoes parse error text from malformed config files", async () => {
		await put([".claude.json"], `{"mcpServers": {"a": "${KEY}" oops`);
		await codex(`[mcp_servers.a]\ncommand = "${KEY}\nbroken = [`);
		const r = await run();
		expect(JSON.stringify(r)).not.toContain(KEY);
		expect(r.unmapped).toContain(".claude.json: invalid JSON");
		expect(
			r.unmapped.some((u) => /^config\.toml: invalid TOML at line \d+ column \d+$/.test(u)),
		).toBe(true);
	});

	it("reports unreadable config files and continues", async () => {
		await fs.mkdir(path.join(fx.home, ".claude.json"), { recursive: true });
		await pi({ ok: { command: "x" } });
		const r = await run();
		expect(r.unmapped).toContain(".claude.json: unreadable (EISDIR)");
		expect(r.servers).toHaveLength(1);
	});

	it("reports Codex cwd, timeouts, enabled=false and Claude headersHelper", async () => {
		await codex(
			[
				"[mcp_servers.c]",
				'command = "x"',
				'cwd = "/work"',
				"startup_timeout_sec = 30",
				"enabled = false",
				"",
			].join("\n"),
		);
		await claude({ h: { type: "http", url: "https://h.example/m", headersHelper: "./get.sh" } });
		const text = (await run()).unmapped.join("\n");
		expect(text).toContain("codex:c: cwd not mapped");
		expect(text).toContain("codex:c: startup_timeout_sec not mapped");
		expect(text).toContain("codex:c: disabled in source; imported as enabled");
		expect(text).toContain("claude:h: headersHelper not mapped");
	});

	it("honors CODEX_HOME, XDG_CONFIG_HOME and PI_CODING_AGENT_DIR", async () => {
		process.env.CODEX_HOME = path.join(fx.home, "cx");
		process.env.XDG_CONFIG_HOME = path.join(fx.home, "xdg");
		process.env.PI_CODING_AGENT_DIR = path.join(fx.home, "pia");
		await put(["cx", "config.toml"], '[mcp_servers.cx]\ncommand = "a"\n');
		await put(["xdg", "opencode", "opencode.json"], { mcp: { oc: { command: ["b"] } } });
		await put(["pia", "mcp.json"], { mcpServers: { pi1: { command: "c" } } });
		const r = await run();
		expect(r.servers.map((s) => s.id).sort()).toEqual(["cx", "oc", "pi1"]);
	});

	it("leaks no secret substring from servers, unmapped or conflicts (all harnesses)", async () => {
		const secrets = [
			"sk-abcdefghijklmnop1234",
			"ghp_abcdefghijklmnopqrstuvwxyz0123456789",
			"xoxb-1111-2222-abcdefgh",
			"AKIAABCDEFGHIJKLMNOP",
			"Zx9Qp3Lm7Rt2Vb5Nc8Kd4Hs",
			"hunter2-plain-password",
			"cookie-secret-value",
			"query-secret-value",
		];
		const [a, b, c, d, e, f, g, h] = secrets as [
			string,
			string,
			string,
			string,
			string,
			string,
			string,
			string,
		];
		await claude({
			dk: { command: "docker", args: ["run", "-e", `GH_TOKEN=${b}`, `--env=PASSWORD=${f}`, e] },
			hd: { command: "x", args: ["--header", `Cookie: ${g}`, "-H", `Authorization: Basic ${a}`] },
			ur: { type: "http", url: `https://me:${f}@h.example/${c}/m?sig=${h}#t=${d}` },
			pa: { command: "mcp-remote", args: [`https://h.example/x?token=${h}`] },
			ev: { command: "x", env: { SECRET_ONE: a } },
			bad: { type: "http", url: `:// ${d}` },
		});
		await codex(
			[
				"[mcp_servers.ur]",
				`url = "https://me:${f}@h.example/${c}/other"`,
				"[mcp_servers.ur.http_headers]",
				`X-Key = "${a}"`,
				"",
			].join("\n"),
		);
		await opencode({
			oc: { type: "remote", url: "https://o.example/m", headers: { Authorization: a } },
		});
		await put([".pi", "agent", "mcp.json"], `{ "mcpServers": ${a} `);
		const r = await run();
		const out = JSON.stringify({
			servers: r.servers,
			unmapped: r.unmapped,
			conflicts: r.conflicts,
		});
		for (const secret of secrets) expect(out).not.toContain(secret);
		expect(r.inlineSecrets.length).toBeGreaterThan(8);
	});

	it("leaks no secret from any round-2 probe form (servers, unmapped, conflicts, inlineSecrets)", async () => {
		const sk = "sk-abcdefghijklmnop5678";
		const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlMTIzNA";
		const pw = "S3cretPassw0rdValue";
		const probes: Record<string, { command: string; args: string[] }> = {
			p1: { command: "x", args: [`-eAPI_KEY=${pw}`] },
			p2: { command: "x", args: [`--api_key=${pw}`, `--access_token=${pw}`] },
			p3: { command: "x", args: [`--token=${pw}`, "positional"] },
			p4: { command: "x", args: [`https://h.example/m?${sk}`] },
			p5: {
				command: "sh",
				args: ["-c", `curl -H 'Authorization: Bearer ${pw}' https://h.example`],
			},
			p6: { command: "x", args: [`postgresql://admin:${pw}@h/db`] },
			p7: { command: "x", args: [`DATABASE_URL=postgres://u:${pw}@h/db`] },
			p8: { command: "x", args: ["--jwt", jwt] },
			p9: { command: "x", args: ["--header", `X_Api_Key: ${pw}`] },
			p10: { command: `run --token=${sk}`, args: [] },
			p11: { command: "x", args: [`https://h.example/${ref("ORG")}-${sk}/m`] },
			p12: { command: "x", args: ["--config", `{"apiKey":"${pw}","nested":{"x":"${sk}"}}`] },
			p13: { command: "x", args: [`--config={"password":"${pw}"`] },
			p14: { command: "x", args: [`--mongo=mongodb://u:${pw}@h1,h2/db`] },
			p15: { command: "x", args: ["--header", `${pw}`, `--header=Bearer ${pw}`] },
			p16: { command: "x", args: [`--${sk}=1`, `${sk}=2`, `-e${sk}=3`] },
			p17: { command: "x", args: ["--flag", `redis://:${pw}@h:6379/0`] },
			p18: {
				command: "bash",
				args: ["-c", `export API_KEY=${pw}; run --password ${pw} --x=${jwt}`],
			},
			p19: { command: "x", args: ["-H", `Authorization: ${pw}`] },
			p20: { command: "x", args: [`--url=https://u:${pw}@h.example/p#${pw}`] },
		};
		await claude(probes);
		const r = await run();
		const out = JSON.stringify({
			servers: r.servers,
			unmapped: r.unmapped,
			conflicts: r.conflicts,
			inlineSecrets: r.inlineSecrets,
		});
		for (const secret of [sk, jwt, pw, jwt.split(".")[1] as string])
			expect(out).not.toContain(secret);
		const get = (id: string) => r.servers.find((x) => x.id === id);
		expect(get("p1")?.args).toEqual([`-eAPI_KEY=${ref("MCP_P1_API_KEY")}`]);
		expect(get("p3")?.args?.[1]).toBe("positional");
		expect(get("p10")?.command).toBe(`run --token=${ref("MCP_P10_TOKEN")}`);
		for (const sec of r.inlineSecrets) expect(sec.key).toMatch(/^[A-Za-z_][A-Za-z0-9_.:-]{0,45}$/);
	});

	it("records env references embedded in args, url and command as names only", async () => {
		await claude({
			refs: {
				command: "run --home=$HOME_DIR",
				args: ["--auth", "$TOKEN", `--x=${ref("API_KEY")}`, "%WIN_VAR%/bin", "{env:OC_VAR}"],
			},
			remote: { type: "http", url: `https://h.example/${ref("ORG")}/mcp?k=${ref("QK")}` },
		});
		const r = await run();
		const get = (id: string) => r.servers.find((x) => x.id === id);
		expect(get("refs")?.env).toEqual(["API_KEY", "HOME_DIR", "OC_VAR", "TOKEN", "WIN_VAR"]);
		expect(get("remote")?.env).toEqual(["ORG", "QK"]);
	});

	it("rejects secret-shaped or invalid env keys, header names and env_vars without leaking them", async () => {
		const sk = "sk-abcdefghijklmnop5678";
		const pw = "S3cretPassw0rdValue";
		await claude({
			e: {
				command: "x",
				env: { [sk]: pw, "bad key": pw, lower: pw, GOOD_KEY: pw },
				headers: { [sk]: pw, "X_Ok-Header": pw },
			},
		});
		await codex(`[mcp_servers.c]\ncommand = "y"\nenv_vars = ["${sk}", "FINE_VAR", "no good"]\n`);
		const r = await run();
		const out = JSON.stringify({
			servers: r.servers,
			unmapped: r.unmapped,
			conflicts: r.conflicts,
			inlineSecrets: r.inlineSecrets,
		});
		expect(out).not.toContain(sk);
		expect(out).not.toContain(pw);
		expect(r.servers.find((x) => x.id === "e")?.env).toEqual(["GOOD_KEY"]);
		expect(r.servers.find((x) => x.id === "c")?.env).toEqual(["FINE_VAR"]);
		expect(r.inlineSecrets.map((i) => i.key)).toEqual(
			expect.arrayContaining(["env:ENTRY0", "GOOD_KEY", "header:HEADER0"]),
		);
		for (const sec of r.inlineSecrets) expect(sec.key).toMatch(/^[A-Za-z_][A-Za-z0-9_.:-]{0,45}$/);
	});

	it("keeps plain, non-secret arguments untouched", async () => {
		await claude({
			ok: {
				command: "npx",
				args: ["-y", "@scope/pkg@1.2.3", "--port", "8080", "--name=demo", "https://h.example/a/b"],
			},
		});
		const r = await run();
		expect(r.servers[0]?.args).toEqual([
			"-y",
			"@scope/pkg@1.2.3",
			"--port",
			"8080",
			"--name=demo",
			"https://h.example/a/b",
		]);
		expect(r.inlineSecrets).toEqual([]);
	});
});
