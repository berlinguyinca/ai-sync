import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { handlePolicyAcceptHook, handlePolicyApply } from "../../../src/cli/commands/policy.js";
import { importHooks } from "../../../src/core/policy/hooks.js";
import { tombstone } from "../../../src/core/policy/identity.js";
import { itemHash, planStructuredIngest } from "../../../src/core/policy/ingest-structured.js";
import { loadPolicy } from "../../../src/core/policy/load.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const home = () => os.homedir();
const settingsFile = () => path.join(home(), ".claude", "settings.json");
const read = (f: string) => fs.readFile(f, "utf8");
const readJson = async (f: string) => JSON.parse(await read(f)) as Record<string, any>;
const policyYaml = async (name: string) =>
	parseYaml(await read(path.join(fx.repoDir, "policy", name))) as Record<string, any>;
const apply = () => handlePolicyApply({ repoDir: fx.repoDir });

let fx: SyncFixture;
let installDir: string;
const saved: Record<string, string | undefined> = {};
const ENV = ["AI_SYNC_INSTALL_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "CODEX_HOME"];

async function seedPolicy(extra: Record<string, unknown> = {}): Promise<void> {
	const dir = path.join(fx.repoDir, "policy");
	await fs.mkdir(path.join(dir, "rules"), { recursive: true });
	await fs.writeFile(
		path.join(dir, "rules", "style.md"),
		"---\nid: style\nharnesses: [all]\nprovenance:\n  source: import:claude\n  addedAt: 2026-01-01T00:00:00Z\n---\nBe terse.\n",
	);
	await fs.writeFile(
		path.join(dir, "permissions.yaml"),
		stringifyYaml({ posture: "no-prompts", allow: ["Bash(ls:*)"], denyFloor: [], ...extra }),
	);
}
const claudeJson = (mcpServers: unknown) =>
	fs.writeFile(path.join(home(), ".claude.json"), JSON.stringify({ mcpServers }));
const writeSettings = (s: unknown) => fs.writeFile(settingsFile(), JSON.stringify(s));

beforeEach(async () => {
	for (const k of ENV) saved[k] = process.env[k];
	fx = await createSyncFixture();
	installDir = await fs.mkdtemp(path.join(os.tmpdir(), "structured-"));
	process.env.AI_SYNC_INSTALL_DIR = installDir;
	await fs.writeFile(path.join(installDir, ".environments.json"), '["claude","codex"]');
	process.env.XDG_CONFIG_HOME = path.join(home(), ".config");
	process.env.XDG_STATE_HOME = path.join(home(), "state");
	process.env.CODEX_HOME = path.join(home(), ".codex");
	await fs.mkdir(path.join(home(), ".claude"), { recursive: true });
	await fs.mkdir(path.join(home(), ".codex"), { recursive: true });
	await seedPolicy();
});

afterEach(async () => {
	for (const k of ENV) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	for (const d of [".claude", ".codex", ".config", "state", ".claude.json"])
		await fs.rm(path.join(home(), d), { recursive: true, force: true });
	await fs.rm(installDir, { recursive: true, force: true });
	await fx.cleanup();
});

describe("structured ingest: allow entries", () => {
	it("adds a new Claude allow entry to permissions.yaml, keeping the floor", async () => {
		await writeSettings({ permissions: { allow: ["Bash(git status:*)", "Bash(ls:*)"] } });
		const out = await apply();
		expect(out.kind === "applied" && out.structured?.added.allow).toBe(1);
		const doc = await policyYaml("permissions.yaml");
		expect(doc.allow).toEqual(["Bash(ls:*)", "Bash(git status:*)"]);
		const again = await apply();
		expect(again.kind === "applied" && again.structured).toBeUndefined();
	});

	it("rejects an allow entry that overlaps the deny floor, even with an empty policy floor", async () => {
		await writeSettings({
			permissions: {
				allow: ["Bash(rm -rf ~)", "Bash(rm -rf /)", "Bash(git push --force origin main)"],
			},
		});
		const out = await apply();
		const doc = await policyYaml("permissions.yaml");
		expect(doc.allow).toEqual(["Bash(ls:*)"]);
		expect(doc.denyFloor).toEqual([]);
		const lines = out.kind === "applied" ? (out.structured?.lines ?? []) : [];
		expect(lines.filter((l) => l.includes("rejected allow"))).toHaveLength(3);
	});
});

describe("structured ingest: secret scan of allow entries and MCP args", () => {
	const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
	// Shaped so the MCP importer's own scrub misses it and only the ingest scan catches it.
	const sendgrid = `SG.${"a1B2c3D4e5f6g7h8i9j0k1"}.${"a1B2c3D4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v"}`;
	const linesOf = (out: Awaited<ReturnType<typeof apply>>) =>
		(out.kind === "applied" ? (out.structured?.lines ?? []) : []).join("\n");

	it("refuses an allow entry holding a secret, reporting rule and position but never the value", async () => {
		await writeSettings({
			permissions: {
				allow: [`Bash(curl -H "Authorization: token ${token}":*)`, "Bash(git status:*)"],
			},
		});
		const lines = linesOf(await apply());
		expect(lines).toMatch(/Ingest refused allow entry .*allow entry #1: /);
		expect(lines).not.toContain(token);
		const text = await read(path.join(fx.repoDir, "policy", "permissions.yaml"));
		expect(text).not.toContain(token);
		expect((await policyYaml("permissions.yaml")).allow).toEqual([
			"Bash(ls:*)",
			"Bash(git status:*)",
		]);
	});

	it("never echoes a secret in a floor-overlapping allow entry", async () => {
		await writeSettings({ permissions: { allow: [`Bash(rm -rf / ${token})`] } });
		const lines = linesOf(await apply());
		expect(lines).not.toContain(token);
		expect(lines).toContain("allow entry #1");
	});

	it("refuses an oversized (scanner-skipped) allow entry", async () => {
		await writeSettings({
			permissions: { allow: [`Bash(${"x".repeat(1_100_000)}:*)`, "Bash(git status:*)"] },
		});
		const lines = linesOf(await apply());
		expect(lines).toContain("allow entry #1: unscanned");
		expect((await policyYaml("permissions.yaml")).allow).toEqual([
			"Bash(ls:*)",
			"Bash(git status:*)",
		]);
	});

	it("refuses an MCP server whose args hold a secret, ingests the others and keeps the local entry", async () => {
		await seedPolicy();
		await claudeJson({
			leaky: { command: "node", args: ["srv.js", sendgrid] },
			plain: { command: "node", args: ["plain.js"] },
		});
		const lines = linesOf(await apply());
		expect(lines).toContain(
			"Ingest refused MCP server leaky (args hold a secret; value not shown)",
		);
		expect(lines).not.toContain(sendgrid);
		const doc = await policyYaml("mcp.yaml");
		expect(doc.servers.map((s: { id: string }) => s.id)).toEqual(["plain"]);
		expect(await read(path.join(fx.repoDir, "policy", "mcp.yaml"))).not.toContain(sendgrid);
		const claude = await readJson(path.join(home(), ".claude.json"));
		expect(Object.keys(claude.mcpServers).sort()).toEqual(["leaky", "plain"]);
	});

	it("refuses an MCP server with oversized (scanner-skipped) args", async () => {
		await claudeJson({
			big: { command: "node", args: ["x".repeat(1_100_000)] },
			plain: { command: "node", args: ["plain.js"] },
		});
		const lines = linesOf(await apply());
		expect(lines).toContain("Ingest refused MCP server big");
		expect((await policyYaml("mcp.yaml")).servers.map((s: { id: string }) => s.id)).toEqual([
			"plain",
		]);
	});
});

describe("structured ingest: MCP servers", () => {
	it("ingests a server with provenance and env names only", async () => {
		await claudeJson({
			demo: { command: "node", args: ["demo.js"], env: { API_URL: "${API_URL}" } },
		});
		await apply();
		const doc = await policyYaml("mcp.yaml");
		expect(doc.servers).toHaveLength(1);
		expect(doc.servers[0]).toMatchObject({ id: "demo", env: ["API_URL"] });
		expect(doc.servers[0].provenance.source).toMatch(/^ingest:/);
	});

	it("holds MCP ingest on an inline secret, reporting its name and never its value", async () => {
		const secret = "sk-live-0123456789abcdefghij";
		await claudeJson({
			demo: { command: "node", args: ["demo.js"], env: { API_TOKEN: secret } },
			plain: { command: "node", args: ["plain.js"] },
		});
		const out = await apply();
		const lines = out.kind === "applied" ? (out.structured?.lines ?? []) : [];
		expect(lines.join("\n")).toContain("MCP_DEMO_API_TOKEN");
		expect(lines.join("\n")).not.toContain(secret);
		await expect(fs.access(path.join(fx.repoDir, "policy", "mcp.yaml"))).rejects.toThrow();
		expect(await read(path.join(home(), ".claude.json"))).toContain(secret);
	});

	it("respects a tombstone for a deleted server", async () => {
		await claudeJson({ demo: { command: "node", args: ["demo.js"] } });
		await apply();
		const server = (await policyYaml("mcp.yaml")).servers[0];
		await fs.writeFile(path.join(fx.repoDir, "policy", "mcp.yaml"), "servers: []\n");
		await fs.writeFile(
			path.join(fx.repoDir, "policy", "tombstones.yaml"),
			stringifyYaml({
				tombstones: [tombstone({ id: "demo", contentHash: itemHash(server) }, "h")],
			}),
		);
		await apply();
		expect((await policyYaml("mcp.yaml")).servers).toEqual([]);
	});
});

describe("structured ingest: hooks", () => {
	const plugin = {
		hooks: {
			PostToolUse: [
				{ matcher: "Edit", hooks: [{ type: "command", command: "/opt/plugin/fmt.sh --fast" }] },
			],
		},
	};

	it("ingests an unmarked Claude hook as pending (renders nowhere), then renders to Codex once accepted", async () => {
		await writeSettings(plugin);
		const out = await apply();
		const lines = out.kind === "applied" ? (out.structured?.lines ?? []) : [];
		expect(lines.join("\n")).toContain("/opt/plugin/fmt.sh --fast");
		const doc = await policyYaml("hooks.yaml");
		expect(doc.hooks).toHaveLength(1);
		expect(doc.hooks[0]).toMatchObject({
			command: "/opt/plugin/fmt.sh --fast",
			harnesses: ["codex", "opencode", "pi"],
		});
		expect(doc.hooks[0].provenance.source).toMatch(/^ingest:claude:/);
		expect(doc.hooks[0].status).toBe("pending");
		await expect(fs.access(path.join(home(), ".codex", "hooks.json"))).rejects.toThrow();
		expect(lines.join("\n")).toContain("PENDING");
		expect(await handlePolicyAcceptHook({ repoDir: fx.repoDir, id: doc.hooks[0].id })).toBe(true);
		expect(await handlePolicyAcceptHook({ repoDir: fx.repoDir, id: doc.hooks[0].id })).toBe(false);
		await apply();
		const codex = await readJson(path.join(home(), ".codex", "hooks.json"));
		expect(JSON.stringify(codex)).toContain("/opt/plugin/fmt.sh --fast");
		expect(JSON.stringify(codex)).toContain(`hook:${doc.hooks[0].id}`);
		expect(JSON.stringify((await readJson(settingsFile())).hooks)).not.toContain("hook:");
		const again = await apply();
		expect(again.kind === "applied" && again.structured).toBeUndefined();
	});

	it("refuses a hook whose command holds a secret, reporting rule and id but never the value", async () => {
		const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
		await writeSettings({
			hooks: {
				PostToolUse: [
					{
						matcher: "Edit",
						hooks: [
							{
								type: "command",
								command: `curl -H "Authorization: token ${token}" https://x.test`,
							},
							{ type: "command", command: "/opt/plugin/clean.sh" },
						],
					},
				],
			},
		});
		const out = await apply();
		const lines = (out.kind === "applied" ? (out.structured?.lines ?? []) : []).join("\n");
		expect(lines).toContain("Ingest refused hook");
		expect(lines).not.toContain(token);
		const doc = await policyYaml("hooks.yaml");
		expect(doc.hooks).toHaveLength(1);
		expect(JSON.stringify(doc)).not.toContain(token);
		expect(doc.hooks[0].command).toBe("/opt/plugin/clean.sh");
	});

	it("never lets an env-prefixed secret reach the id, the report or hooks.yaml", async () => {
		const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
		await writeSettings({
			hooks: {
				PostToolUse: [
					{
						hooks: [
							{ type: "command", command: `GITHUB_TOKEN=${token} /opt/x/run.sh` },
							{ type: "command", command: "API_MODE=fast /opt/x/ok.sh" },
						],
					},
				],
			},
		});
		const imported = (await importHooks(home())).hooks;
		expect(JSON.stringify(imported.map((h) => h.id))).not.toContain(token);
		expect(imported.map((h) => h.id.replace(/-[0-9a-f]{8}$/, "")).sort()).toEqual([
			"ok.sh",
			"run.sh",
		]);
		const out = await apply();
		const lines = (out.kind === "applied" ? (out.structured?.lines ?? []) : []).join("\n");
		expect(lines).toContain("Ingest refused hook");
		expect(lines).toMatch(/post_tool refused hook 1: /);
		expect(lines).not.toContain(token);
		expect(lines).not.toContain("github_token");
		const text = await read(path.join(fx.repoDir, "policy", "hooks.yaml"));
		expect(text).not.toContain(token);
		expect(text).toContain("ok.sh");
	});

	it("respects a tombstone for a deleted hook", async () => {
		await writeSettings(plugin);
		const [imported] = (await importHooks(home())).hooks;
		await fs.writeFile(
			path.join(fx.repoDir, "policy", "tombstones.yaml"),
			stringifyYaml({
				tombstones: [
					tombstone({ id: imported?.id ?? "", contentHash: itemHash(imported as never) }, "h"),
				],
			}),
		);
		await apply();
		await expect(fs.access(path.join(fx.repoDir, "policy", "hooks.yaml"))).rejects.toThrow();
	});
});

describe("held MCP ingest preserves local servers", () => {
	const secret = "sk-live-0123456789abcdefghij";
	const seedServer = () =>
		fs.writeFile(
			path.join(fx.repoDir, "policy", "mcp.yaml"),
			stringifyYaml({
				servers: [
					{
						id: "shared",
						transport: "stdio",
						command: "node",
						args: ["shared.js"],
						env: [],
						provenance: { source: "import:claude", addedAt: "2026-01-01T00:00:00Z" },
					},
				],
			}),
		);

	it("keeps a held local server in .claude.json while rendering policy servers", async () => {
		await seedServer();
		await claudeJson({
			demo: { command: "node", args: ["demo.js"], env: { API_TOKEN: secret } },
		});
		const out = await apply();
		expect(out.kind === "applied" && out.structured?.lines.join("\n")).toContain("MCP ingest held");
		const servers = (await readJson(path.join(home(), ".claude.json"))).mcpServers;
		expect(Object.keys(servers).sort()).toEqual(["demo", "shared"]);
		expect(servers.demo.env.API_TOKEN).toBe(secret);
	});

	it("keeps a held local server in codex config.toml", async () => {
		await seedServer();
		await claudeJson({
			demo: { command: "node", args: ["demo.js"], env: { API_TOKEN: secret } },
		});
		await fs.writeFile(
			path.join(home(), ".codex", "config.toml"),
			'[mcp_servers.localonly]\ncommand = "keep-me"\n',
		);
		await apply();
		const text = await read(path.join(home(), ".codex", "config.toml"));
		expect(text).toContain("localonly");
		expect(text).toContain("shared");
	});

	it("ingests an unheld local server next to the policy ones", async () => {
		await seedServer();
		await claudeJson({ stale: { command: "node", args: ["stale.js"] } });
		await apply();
		const servers = (await readJson(path.join(home(), ".claude.json"))).mcpServers;
		expect(Object.keys(servers).sort()).toEqual(["shared", "stale"]);
	});
});

describe("held MCP ingest report", () => {
	const secret = "sk-live-0123456789abcdefghij";
	const retained = "MCP servers kept as local-only on";
	const linesOf = (out: Awaited<ReturnType<typeof apply>>) =>
		out.kind === "applied" ? (out.structured?.lines ?? []) : [];

	it("names the harnesses whose local servers were kept, once, never args or env", async () => {
		await claudeJson({ demo: { command: "node", args: ["demo.js"], env: { API_TOKEN: secret } } });
		await fs.writeFile(
			path.join(home(), ".codex", "config.toml"),
			'[mcp_servers.localonly]\ncommand = "keep-me"\nargs = ["--flag"]\n',
		);
		const lines = linesOf(await apply());
		const kept = lines.filter((l) => l.includes(retained));
		expect(kept).toEqual([`${retained} claude, codex while ingest is held`]);
		expect(lines.join("\n")).not.toContain(secret);
		expect(lines.join("\n")).not.toContain("--flag");
	});

	it("says nothing about retained servers when ingest is not held", async () => {
		await claudeJson({ plain: { command: "node", args: ["plain.js"] } });
		expect(linesOf(await apply()).some((l) => l.includes(retained))).toBe(false);
	});

	it("also reports servers kept because one was refused", async () => {
		const sendgrid = `SG.${"a1B2c3D4e5f6g7h8i9j0k1"}.${"a1B2c3D4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v"}`;
		await claudeJson({ leaky: { command: "node", args: ["srv.js", sendgrid] } });
		const lines = linesOf(await apply());
		expect(lines.filter((l) => l.includes(retained))).toEqual([
			`${retained} claude while ingest is held`,
		]);
		const servers = (await readJson(path.join(home(), ".claude.json"))).mcpServers;
		expect(Object.keys(servers)).toContain("leaky");
	});
});

describe("ingest scoped to --harness", () => {
	const codexToml = '[mcp_servers.codexonly]\ncommand = "cx"\n';

	it("apply --harness claude ingests nothing from the codex config", async () => {
		await claudeJson({ claudeonly: { command: "node", args: ["c.js"] } });
		await fs.writeFile(path.join(home(), ".codex", "config.toml"), codexToml);
		await handlePolicyApply({ repoDir: fx.repoDir, harness: "claude" });
		const ids = (
			(await read(path.join(fx.repoDir, "policy", "mcp.yaml"))).match(/id: (\S+)/g) ?? []
		)
			.map((m) => m.slice(4))
			.sort();
		expect(ids).toEqual(["claudeonly"]);
	});

	it("apply --harness codex does not ingest claude servers, allows or hooks", async () => {
		await claudeJson({ claudeonly: { command: "node", args: ["c.js"] } });
		await writeSettings({
			permissions: { allow: ["Bash(git status:*)"] },
			hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
		});
		await fs.writeFile(path.join(home(), ".codex", "config.toml"), codexToml);
		await handlePolicyApply({ repoDir: fx.repoDir, harness: "codex" });
		const mcp = await read(path.join(fx.repoDir, "policy", "mcp.yaml"));
		expect(mcp).toContain("codexonly");
		expect(mcp).not.toContain("claudeonly");
		expect((await policyYaml("permissions.yaml")).allow).toEqual(["Bash(ls:*)"]);
		await expect(read(path.join(fx.repoDir, "policy", "hooks.yaml"))).rejects.toThrow();
	});

	it("keeps denies cross-harness: a codex deny still blocks a claude allow under --harness claude", async () => {
		await writeSettings({ permissions: { allow: ["Bash(git status:*)", "Bash(ls -la:*)"] } });
		await fs.mkdir(path.join(home(), ".codex", "rules"), { recursive: true });
		await fs.writeFile(
			path.join(home(), ".codex", "rules", "x.rules"),
			'prefix_rule(pattern=["git", "status"], decision="forbidden")\n',
		);
		const loaded = await loadPolicy(fx.repoDir);
		if (loaded.kind !== "loaded") throw new Error("policy not loaded");
		const plan = await planStructuredIngest(loaded.policy, home(), "h", { harnesses: ["claude"] });
		expect(plan.allow).toEqual(["Bash(ls -la:*)"]);
	});

	it("planStructuredIngest unscoped still reads every harness", async () => {
		await claudeJson({ claudeonly: { command: "node", args: ["c.js"] } });
		await fs.writeFile(path.join(home(), ".codex", "config.toml"), codexToml);
		const loaded = await loadPolicy(fx.repoDir);
		if (loaded.kind !== "loaded") throw new Error("policy not loaded");
		const plan = await planStructuredIngest(loaded.policy, home(), "h");
		expect(plan.mcp.map((s) => s.id).sort()).toEqual(["claudeonly", "codexonly"]);
		const scoped = await planStructuredIngest(loaded.policy, home(), "h", { harnesses: ["codex"] });
		expect(scoped.mcp.map((s) => s.id)).toEqual(["codexonly"]);
	});
});

describe("policy YAML comments survive rewrites", () => {
	const policyFile = (name: string) => path.join(fx.repoDir, "policy", name);
	const PERMS =
		"# permissions header\nposture: no-prompts\nallow:\n  - Bash(ls:*) # listing\ndenyFloor: []\n";
	const HOOKS = `# hooks header
hooks:
  # about fmt-1
  - id: fmt-1
    event: post_tool
    command: /opt/fmt.sh
    harnesses: [ codex ]
    status: pending # awaiting review
    provenance:
      source: ingest:claude:h
      addedAt: 2026-01-01T00:00:00Z
  - id: fmt-2 # second
    event: post_tool
    command: /opt/fmt2.sh
    harnesses: [ codex ]
    status: pending
    provenance:
      source: ingest:claude:h
      addedAt: 2026-01-01T00:00:00Z
`;

	it("accept-hook keeps comments and changes only the target status", async () => {
		await fs.writeFile(policyFile("hooks.yaml"), HOOKS);
		expect(await handlePolicyAcceptHook({ repoDir: fx.repoDir, id: "fmt-1" })).toBe(true);
		const text = await read(policyFile("hooks.yaml"));
		for (const c of ["# hooks header", "# about fmt-1", "# awaiting review", "# second"])
			expect(text).toContain(c);
		expect(text.replace("status: active", "status: pending")).toBe(HOOKS);
		const loaded = await loadPolicy(fx.repoDir);
		expect(loaded.kind === "loaded" && loaded.policy.hooks.map((h) => h.status)).toEqual([
			"active",
			"pending",
		]);
	});

	it("ingest appends to commented permissions.yaml and mcp.yaml, keeping the comments", async () => {
		await fs.writeFile(policyFile("permissions.yaml"), PERMS);
		await fs.writeFile(policyFile("mcp.yaml"), "# servers header\nservers: []\n");
		await writeSettings({ permissions: { allow: ["Bash(ls:*)", "Bash(git status:*)"] } });
		await claudeJson({ plain: { command: "node", args: ["plain.js"] } });
		await apply();
		const perms = await read(policyFile("permissions.yaml"));
		expect(perms).toContain("# permissions header");
		expect(perms).toContain("# listing");
		expect(perms).toContain("Bash(git status:*)");
		const mcp = await read(policyFile("mcp.yaml"));
		expect(mcp).toContain("# servers header");
		expect(mcp).toContain("id: plain");
		const loaded = await loadPolicy(fx.repoDir);
		expect(loaded.kind).toBe("loaded");
	});

	it("ingest appends a hook to a commented hooks.yaml, as pending", async () => {
		await fs.writeFile(policyFile("hooks.yaml"), HOOKS);
		await writeSettings({
			hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
		});
		await apply();
		const text = await read(policyFile("hooks.yaml"));
		expect(text.startsWith(HOOKS.trimEnd())).toBe(true);
		const loaded = await loadPolicy(fx.repoDir);
		expect(loaded.kind === "loaded" && loaded.policy.hooks).toHaveLength(3);
	});

	it("creates a missing policy file without comments", async () => {
		await writeSettings({
			hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
		});
		await apply();
		const text = await read(policyFile("hooks.yaml"));
		expect(text).not.toContain("#");
		const loaded = await loadPolicy(fx.repoDir);
		expect(loaded.kind === "loaded" && loaded.policy.hooks).toHaveLength(1);
	});
});

describe("refused hook labels", () => {
	const tok = (n: string) => `ghp_${n.repeat(40).slice(0, 36)}`;
	const bad = (event: string, n: string) => ({
		hooks: [{ type: "command", command: `GITHUB_TOKEN=${tok(n)} /opt/x/${n}.sh` }],
		event,
	});
	const settings = (clean: boolean) => ({
		hooks: {
			PreToolUse: [
				...(clean ? [{ hooks: [{ type: "command", command: "/opt/x/clean-pre.sh" }] }] : []),
				{ hooks: bad("PreToolUse", "a").hooks },
				{ hooks: bad("PreToolUse", "b").hooks },
			],
			PostToolUse: [
				...(clean ? [{ hooks: [{ type: "command", command: "/opt/x/clean-post.sh" }] }] : []),
				{ hooks: bad("PostToolUse", "c").hooks },
			],
		},
	});
	const labels = async (): Promise<string[]> => {
		const loaded = await loadPolicy(fx.repoDir);
		if (loaded.kind !== "loaded") throw new Error("policy not loaded");
		return (await planStructuredIngest(loaded.policy, home(), "h")).refused;
	};

	it("numbers refused hooks per event and keeps labels when a clean hook is inserted before them", async () => {
		await writeSettings(settings(false));
		const before = await labels();
		expect(before.map((l) => l.replace(/: .*/, ""))).toEqual([
			"pre_tool refused hook 1",
			"pre_tool refused hook 2",
			"post_tool refused hook 1",
		]);
		await writeSettings(settings(true));
		expect(await labels()).toEqual(before);
		expect(before.join("\n")).not.toContain("ghp_");
	});
});
