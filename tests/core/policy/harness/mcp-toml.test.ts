import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parse } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { floorEnforcement, renderHarness } from "../../../../src/core/policy/harness/index.js";
import { renderCodexMcp, renderPiMcp } from "../../../../src/core/policy/harness/mcp-toml.js";
import type { McpServer, Policy } from "../../../../src/core/policy/schema.js";
import { writeOwned } from "../../../../src/core/policy/write.js";
import { getStateDir } from "../../../../src/platform/paths.js";
import { createSyncFixture, type SyncFixture } from "../../../helpers/git-fixture.js";

const prov = { source: "import:test", addedAt: "2026-11-30T00:00:00Z" };
const STDIO: McpServer = {
	id: "files",
	provenance: prov,
	transport: "stdio",
	command: "npx",
	args: ["-y", "@x/files"],
	env: ["FILES_TOKEN"],
};
const HTTP: McpServer = {
	id: "docs",
	provenance: prov,
	transport: "http",
	url: "https://docs.example.com/mcp",
	env: [],
};
const SSE: McpServer = {
	id: "ev",
	provenance: prov,
	transport: "sse",
	url: "https://e.example.com/sse",
	env: ["EV_KEY"],
};

function policy(mcp: McpServer[]): Policy {
	return {
		rules: [],
		permissions: { posture: "no-prompts", allow: [], denyFloor: [] },
		mcp,
		skills: [],
		hooks: [],
		machines: [],
		tombstones: [],
	} as unknown as Policy;
}

let fx: SyncFixture;
let ctx: { machine: null; home: string; os: NodeJS.Platform };
let codexDir: string;
let piDir: string;
const saved: Record<string, string | undefined> = {};
const ENV = ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "CODEX_HOME", "PI_CODING_AGENT_DIR"];
beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["codex", "pi"] });
	for (const k of ENV) saved[k] = process.env[k];
	codexDir = path.join(fx.home, "codex-home");
	piDir = path.join(fx.home, "pi-home");
	process.env.CODEX_HOME = codexDir;
	process.env.PI_CODING_AGENT_DIR = piDir;
	process.env.XDG_CONFIG_HOME = path.join(fx.home, ".config");
	process.env.XDG_STATE_HOME = path.join(fx.home, "state");
	ctx = { machine: null, home: fx.home, os: "linux" };
	await fs.mkdir(codexDir, { recursive: true });
	await fs.mkdir(piDir, { recursive: true });
});
afterEach(async () => {
	for (const k of ENV) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	await fx.cleanup();
});

const backupRoot = () => path.join(getStateDir(), "backups", "policy", "run");
const cfg = () => path.join(codexDir, "config.toml");

async function applyAll(render: ReturnType<typeof renderHarness>): Promise<void> {
	for (const { path: file, ...rest } of render.files) {
		await writeOwned({ ...rest, file, backupRoot: backupRoot() });
	}
}

describe("renderCodexMcp", () => {
	it("renders stdio with env_vars and http with url; sse is unsupported", () => {
		const r = renderCodexMcp(policy([STDIO, HTTP, SSE]));
		expect(r.files[0]?.owned).toEqual(["mcp_servers"]);
		expect(r.files[0]?.next).toEqual({
			mcp_servers: {
				files: { command: "npx", args: ["-y", "@x/files"], env_vars: ["FILES_TOKEN"] },
				docs: { url: "https://docs.example.com/mcp" },
			},
		});
		expect(r.unsupported).toHaveLength(1);
		expect(r.unsupported[0]).toMatchObject({ harness: "codex", id: "ev" });
	});

	it("reports env on an http server and renders nothing for no servers", () => {
		const withEnv: McpServer = { ...HTTP, env: ["DOCS_KEY"] };
		const r = renderCodexMcp(policy([withEnv]));
		expect(r.unsupported).toHaveLength(1);
		expect(renderCodexMcp(policy([])).files).toEqual([]);
	});

	it("keeps comments and other keys; two servers present after apply", async () => {
		await fs.writeFile(cfg(), `# my codex notes\nmodel = "gpt-5"\n\n[profiles.x]\nmodel = "y"\n`);
		await applyAll(renderHarness("codex", policy([STDIO, HTTP]), ctx));
		const text = await fs.readFile(cfg(), "utf8");
		expect(text).toContain("# my codex notes");
		expect(text).toContain("[mcp_servers.files]");
		expect(text).toContain("[mcp_servers.docs]");
		const t = parse(text) as Record<string, unknown>;
		expect(t.model).toBe("gpt-5");
		expect(Object.keys(t.mcp_servers as object)).toEqual(["files", "docs"]);
	});
});

describe("Codex permissions + MCP share config.toml", () => {
	const seed = `# keep me\n[mcp_servers.legacy]\ncommand = "old"\napprove = true\n\n[projects."/x"]\ntrust_level = "trusted"\n`;

	for (const order of ["forward", "reverse"] as const) {
		it(`both renderers survive applied ${order}`, async () => {
			await fs.writeFile(cfg(), seed);
			const render = renderHarness("codex", policy([STDIO, HTTP]), ctx);
			const configs = render.files.filter((f) => f.path === cfg());
			expect(configs).toHaveLength(2);
			const ordered = order === "forward" ? render.files : [...render.files].reverse();
			await applyAll({ files: ordered, unsupported: [] });
			const text = await fs.readFile(cfg(), "utf8");
			expect(text).toContain("# keep me");
			const t = parse(text) as Record<string, Record<string, unknown>>;
			expect(t.approval_policy).toBe("never");
			expect(t.sandbox_mode).toBe("danger-full-access");
			expect(Object.keys(t.mcp_servers as object)).toEqual(["files", "docs"]);
			expect(JSON.stringify(t.mcp_servers)).not.toContain("approve");
			expect(JSON.stringify(t.projects ?? {})).not.toContain("trust_level");
			expect((await floorEnforcement("codex", render)).status).toBe("in-sync");
		});
	}

	it("without policy servers permissions still strips approve", async () => {
		await fs.writeFile(cfg(), seed);
		const render = renderHarness("codex", policy([]), ctx);
		await applyAll(render);
		const t = parse(await fs.readFile(cfg(), "utf8")) as Record<string, Record<string, unknown>>;
		expect(JSON.stringify(t.mcp_servers)).not.toContain("approve");
		expect(t.mcp_servers?.legacy).toBeDefined();
	});

	it("only sse servers: permissions keeps ownership, nothing lost", async () => {
		await fs.writeFile(cfg(), seed);
		const render = renderHarness("codex", policy([SSE]), ctx);
		expect(render.unsupported.some((u) => u.id === "ev")).toBe(true);
		await applyAll(render);
		const t = parse(await fs.readFile(cfg(), "utf8")) as Record<string, Record<string, unknown>>;
		expect(JSON.stringify(t.mcp_servers)).not.toContain("approve");
	});
});

describe("renderPiMcp", () => {
	it("reports every server unsupported when Pi has no MCP host", () => {
		const r = renderPiMcp(policy([STDIO, HTTP]));
		expect(r.files).toEqual([]);
		expect(r.unsupported).toHaveLength(2);
		expect(r.unsupported[0]).toMatchObject({ harness: "pi", id: "files" });
		expect(r.unsupported[0]?.reason).toContain("no MCP host");
		const all = renderHarness("pi", policy([STDIO, HTTP]), ctx);
		expect(all.unsupported.filter((u) => u.reason.includes("no MCP host"))).toHaveLength(2);
	});

	it("renders mcp.json in Claude mcpServers shape when mcp.json exists", async () => {
		await fs.writeFile(path.join(piDir, "mcp.json"), `{ "settings": { "toolPrefix": "x" } }\n`);
		const r = renderPiMcp(policy([STDIO, HTTP]));
		expect(r.unsupported).toEqual([]);
		await applyAll(renderHarness("pi", policy([STDIO, HTTP]), ctx));
		const json = JSON.parse(await fs.readFile(path.join(piDir, "mcp.json"), "utf8"));
		expect(json.settings).toEqual({ toolPrefix: "x" });
		expect(json.mcpServers.files).toEqual({
			command: "npx",
			args: ["-y", "@x/files"],
			env: { FILES_TOKEN: "${FILES_TOKEN}" },
		});
		expect(json.mcpServers.docs).toEqual({ url: "https://docs.example.com/mcp" });
	});

	it("detects an MCP extension, ignores ai-sync's own extensions, renders nothing for none", async () => {
		await fs.mkdir(path.join(piDir, "extensions"), { recursive: true });
		await fs.writeFile(path.join(piDir, "extensions", "ai-sync-mcp-thing.ts"), "");
		expect(renderPiMcp(policy([STDIO])).files).toEqual([]);
		await fs.writeFile(path.join(piDir, "extensions", "pi-mcp-adapter.ts"), "");
		expect(renderPiMcp(policy([STDIO])).files).toHaveLength(1);
		expect(renderPiMcp(policy([])).files).toEqual([]);
	});

	it("reports env on a url server when rendering", async () => {
		await fs.writeFile(path.join(piDir, "mcp.json"), "{}\n");
		const r = renderPiMcp(policy([{ ...HTTP, env: ["K"] }]));
		expect(r.unsupported).toHaveLength(1);
	});
});
