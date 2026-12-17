import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { floorEnforcement, renderHarness } from "../../../../src/core/policy/harness/index.js";
import {
	renderClaudeMcp,
	renderOpenCodeMcp,
} from "../../../../src/core/policy/harness/mcp-json.js";
import { renderPiMcp } from "../../../../src/core/policy/harness/mcp-toml.js";
import type { McpServer, Policy } from "../../../../src/core/policy/schema.js";
import { planOwned, writeOwned } from "../../../../src/core/policy/write.js";
import { getStateDir } from "../../../../src/platform/paths.js";
import { createSyncFixture, type SyncFixture } from "../../../helpers/git-fixture.js";

const prov = { source: "import:test", addedAt: "2026-11-30T00:00:00Z" };
const STDIO: McpServer = {
	id: "files",
	provenance: prov,
	transport: "stdio",
	command: "npx",
	args: ["-y", "@x/files"],
	env: ["FILES_TOKEN", "FILES_ROOT"],
};
const HTTP: McpServer = {
	id: "docs",
	provenance: prov,
	transport: "http",
	url: "https://docs.example.com/mcp",
	env: [],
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

const ctx = (home: string) => ({ machine: null, home, os: "linux" as NodeJS.Platform });

let fx: SyncFixture;
let prevXdg: string | undefined;
let prevCfg: string | undefined;
beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["claude", "opencode"] });
	prevXdg = process.env.XDG_STATE_HOME;
	prevCfg = process.env.XDG_CONFIG_HOME;
	process.env.XDG_CONFIG_HOME = path.join(fx.home, ".config");
	process.env.XDG_STATE_HOME = path.join(fx.home, "state");
});
afterEach(async () => {
	if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = prevXdg;
	if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = prevCfg;
	await fx.cleanup();
});

describe("keepLocalMcp", () => {
	const keep = { ...ctx("/unused"), keepLocalMcp: true };

	it("OpenCode keeps a local server next to policy servers", async () => {
		const dir = path.join(fx.home, ".config", "opencode");
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(
			path.join(dir, "opencode.json"),
			JSON.stringify({ mcp: { localonly: { type: "local", command: ["x"] } } }),
		);
		const f = renderOpenCodeMcp(policy([STDIO]), { ...keep, home: fx.home }).files[0];
		expect(Object.keys((f?.next as { mcp: object }).mcp)).toEqual(["localonly", "files"]);
	});

	it("Pi keeps a local server in mcp.json", async () => {
		const prev = process.env.PI_CODING_AGENT_DIR;
		const piDir = path.join(fx.home, ".pi", "agent");
		process.env.PI_CODING_AGENT_DIR = piDir;
		try {
			await fs.mkdir(piDir, { recursive: true });
			await fs.writeFile(
				path.join(piDir, "mcp.json"),
				JSON.stringify({ mcpServers: { localonly: { command: "x" } } }),
			);
			const f = renderPiMcp(policy([STDIO]), keep).files[0];
			expect(Object.keys((f?.next as { mcpServers: object }).mcpServers)).toEqual([
				"localonly",
				"files",
			]);
		} finally {
			if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prev;
		}
	});

	it("throws on an unparseable config instead of dropping its servers", async () => {
		await fs.writeFile(path.join(fx.home, ".claude.json"), "{ not json");
		expect(() => renderClaudeMcp(policy([STDIO]), { ...keep, home: fx.home })).toThrow(
			/cannot parse/,
		);
	});

	it("treats a missing config as no local servers", () => {
		const f = renderClaudeMcp(policy([STDIO]), { ...keep, home: fx.home }).files[0];
		expect(Object.keys((f?.next as { mcpServers: object }).mcpServers)).toEqual(["files"]);
	});
});

describe("renderClaudeMcp", () => {
	it("owns mcpServers in ~/.claude.json with ${NAME} env references", () => {
		const r = renderClaudeMcp(policy([STDIO, HTTP]), ctx(fx.home));
		const f = r.files[0];
		expect(f?.path).toBe(path.join(fx.home, ".claude.json"));
		expect(f?.owned).toEqual(["mcpServers"]);
		expect(f?.next).toEqual({
			mcpServers: {
				files: {
					type: "stdio",
					command: "npx",
					args: ["-y", "@x/files"],
					env: { FILES_TOKEN: "${FILES_TOKEN}", FILES_ROOT: "${FILES_ROOT}" },
				},
				docs: { type: "http", url: "https://docs.example.com/mcp" },
			},
		});
		expect(r.unsupported).toEqual([]);
	});

	it("renders sse and reports env on a url server as unsupported", () => {
		const sse: McpServer = {
			id: "ev",
			provenance: prov,
			transport: "sse",
			url: "https://e.example.com/sse",
			env: ["EV_KEY"],
		};
		const r = renderClaudeMcp(policy([sse]), ctx(fx.home));
		expect(r.files[0]?.next).toEqual({
			mcpServers: { ev: { type: "sse", url: "https://e.example.com/sse" } },
		});
		expect(r.unsupported).toHaveLength(1);
		expect(r.unsupported[0]).toMatchObject({ harness: "claude", id: "ev" });
		expect(JSON.stringify(r.unsupported)).not.toContain("secret");
	});

	it("renders nothing when there are no servers", () => {
		expect(renderClaudeMcp(policy([]), ctx(fx.home)).files).toEqual([]);
	});
});

describe("renderOpenCodeMcp", () => {
	it("owns mcp in opencode.json with {env:NAME} references", () => {
		const r = renderOpenCodeMcp(policy([STDIO, HTTP]), ctx(fx.home));
		const f = r.files[0];
		expect(f?.path).toBe(path.join(fx.home, ".config", "opencode", "opencode.json"));
		expect(f?.owned).toEqual(["mcp"]);
		expect(f?.next).toEqual({
			mcp: {
				files: {
					type: "local",
					command: ["npx", "-y", "@x/files"],
					environment: { FILES_TOKEN: "{env:FILES_TOKEN}", FILES_ROOT: "{env:FILES_ROOT}" },
				},
				docs: { type: "remote", url: "https://docs.example.com/mcp" },
			},
		});
		expect(r.unsupported).toEqual([]);
	});

	it("renders the same server ids as Claude", () => {
		const p = policy([STDIO, HTTP]);
		const c = renderClaudeMcp(p, ctx(fx.home)).files[0]?.next as { mcpServers: object };
		const o = renderOpenCodeMcp(p, ctx(fx.home)).files[0]?.next as { mcp: object };
		expect(Object.keys(c.mcpServers)).toEqual(Object.keys(o.mcp));
	});
});

describe("apply into real files", () => {
	const backupRoot = () => path.join(getStateDir(), "backups", "policy", "run");

	it("preserves other keys in ~/.claude.json and is idempotent", async () => {
		const file = path.join(fx.home, ".claude.json");
		await fs.writeFile(
			file,
			`{\n  "numStartups": 4,\n  "mcpServers": { "old": { "command": "x" } }\n}\n`,
		);
		const f = renderClaudeMcp(policy([STDIO, HTTP]), ctx(fx.home)).files[0];
		if (!f) throw new Error("no file");
		const { path: file2, ...rest } = f;
		const res = await writeOwned({ ...rest, file: file2, backupRoot: backupRoot() });
		expect(res.changed).toBe(true);
		const json = JSON.parse(await fs.readFile(file, "utf8"));
		expect(json.numStartups).toBe(4);
		expect(Object.keys(json.mcpServers)).toEqual(["files", "docs"]);
		expect((await planOwned({ ...rest, file: file2 })).changed).toBe(false);
	});

	it("coexists with OpenCode permissions: both applied, other keys kept, diff in sync", async () => {
		const file = path.join(fx.home, ".config", "opencode", "opencode.json");
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(
			file,
			`{ "theme": "dark", "agent": { "build": { "permission": { "edit": "ask" } } } }\n`,
		);
		const p = policy([STDIO, HTTP]);
		const render = renderHarness("opencode", p, ctx(fx.home));
		expect(render.files.filter((f) => f.path === file)).toHaveLength(2);
		for (const { path: target, ...rest } of render.files) {
			await writeOwned({ ...rest, file: target, backupRoot: backupRoot() });
		}
		const json = JSON.parse(await fs.readFile(file, "utf8"));
		expect(json.theme).toBe("dark");
		expect(Object.keys(json.mcp)).toEqual(["files", "docs"]);
		expect(json.permission).toBeDefined();
		expect(json.agent.build.permission).toEqual(json.permission);
		const item = await floorEnforcement("opencode", render);
		expect(item.status).toBe("in-sync");
	});

	it("is registered for claude", () => {
		const r = renderHarness("claude", policy([STDIO]), ctx(fx.home));
		expect(r.files.map((f) => path.basename(f.path))).toContain(".claude.json");
	});
});
