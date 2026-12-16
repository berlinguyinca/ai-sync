import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handlePolicyImport, registerPolicyCommand } from "../../../src/cli/commands/policy.js";
import { importMcp } from "../../../src/core/policy/mcp.js";
import { migrateInlineSecrets, toSecretName } from "../../../src/core/secrets/migrate-inline.js";
import {
	getSecret,
	RECIPIENTS_FILE,
	type SecretsContext,
	setSecret,
} from "../../../src/core/secrets/store.js";
import { getStateDir } from "../../../src/platform/paths.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const has = (bin: string): boolean =>
	spawnSync(bin, ["--version"], { stdio: "ignore" }).status === 0 ||
	spawnSync(bin, ["-version"], { stdio: "ignore" }).status === 0;
const haveTools = has("sops") && has("age-keygen");
if (!haveTools) console.warn("SKIP migrate-inline tests: sops and/or age-keygen not on PATH");

const VALUE = "synthetic-ctx7-value-0f9e8d7c6b5a4938";
const NAME = "MCP_CONTEXT7_API_KEY";

const home = (): string => os.homedir();
const claudeJson = (): string => path.join(home(), ".claude.json");
const openCodeJson = (): string =>
	path.join(process.env.XDG_CONFIG_HOME ?? "", "opencode", "opencode.json");

let fx: SyncFixture;
let ctx: SecretsContext;
let backupRoot: string;
let savedPath: string | undefined;

const openCodeConfig = (value: string = VALUE, name = "context7"): string =>
	`${JSON.stringify(
		{
			mcp: {
				[name]: {
					type: "local",
					command: ["npx", "-y", "@upstash/context7-mcp"],
					environment: { API_KEY: value },
				},
			},
		},
		null,
		"\t",
	)}\n`;

function write(file: string, content: string, mode = 0o644): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content, { mode });
	fs.chmodSync(file, mode);
}

function listAll(dir: string): string[] {
	return fs.readdirSync(dir, { withFileTypes: true, recursive: true }).flatMap((e) => {
		const p = path.join(e.parentPath, e.name);
		return e.isFile() && !p.includes(`${path.sep}.git${path.sep}`) ? [p] : [];
	});
}

function repoHasValue(value: string): boolean {
	return listAll(fx.repoDir).some((f) => fs.readFileSync(f).includes(Buffer.from(value)));
}

beforeEach(async () => {
	fx = await createSyncFixture();
	const stateDir = getStateDir();
	fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	const keyFile = path.join(stateDir, "age-key.txt");
	if (haveTools) {
		execFileSync("age-keygen", ["-o", keyFile], { stdio: "ignore" });
		fs.chmodSync(keyFile, 0o600);
		const pub = /public key: (age1\S+)/.exec(fs.readFileSync(keyFile, "utf8"))?.[1] ?? "";
		fs.mkdirSync(path.join(fx.repoDir, "policy"), { recursive: true });
		fs.writeFileSync(path.join(fx.repoDir, RECIPIENTS_FILE), `${pub}\n`);
	}
	ctx = { repoDir: fx.repoDir, home: home(), stateDir, keyFile };
	backupRoot = path.join(stateDir, "backups", "policy", "t");
	savedPath = process.env.PATH;
	delete process.env[NAME];
});

afterEach(async () => {
	process.env.PATH = savedPath;
	delete process.env[NAME];
	for (const f of [claudeJson(), openCodeJson()]) fs.rmSync(f, { force: true });
	fs.rmSync(getStateDir(), { recursive: true, force: true });
	await fx.cleanup();
});

describe("toSecretName", () => {
	it("builds MCP_<SERVER>_<KEY> in upper snake case", () => {
		expect(toSecretName("context7", "API_KEY")).toBe(NAME);
		expect(toSecretName("my-server.v2", "api-key")).toBe("MCP_MY_SERVER_V2_API_KEY");
	});
});

describe.skipIf(!haveTools)("migrateInlineSecrets (real sops + age)", () => {
	it("moves an OpenCode inline key into the store and leaves a reference", async () => {
		write(openCodeJson(), openCodeConfig(), 0o640);
		const { inlineSecrets } = await importMcp(home());
		expect(inlineSecrets).toHaveLength(1);

		const res = await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });

		expect(res).toEqual({ moved: [NAME], failed: [], skipped: [] });
		const after = fs.readFileSync(openCodeJson(), "utf8");
		expect(after).toBe(openCodeConfig("{env:MCP_CONTEXT7_API_KEY}"));
		expect(after).not.toContain(VALUE);
		expect(await getSecret(NAME, ctx)).toBe(VALUE);
		expect(fs.statSync(openCodeJson()).mode & 0o777).toBe(0o640);
		expect(repoHasValue(VALUE)).toBe(false);
		expect(JSON.stringify(res)).not.toContain(VALUE);
	});

	it("backs the file up with mode 600 before rewriting it", async () => {
		write(openCodeJson(), openCodeConfig());
		const { inlineSecrets } = await importMcp(home());
		await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });
		const backups = fs.readdirSync(backupRoot);
		expect(backups).toHaveLength(1);
		const b = path.join(backupRoot, backups[0] ?? "");
		expect(fs.statSync(b).mode & 0o777).toBe(0o600);
		expect(fs.readFileSync(b, "utf8")).toBe(openCodeConfig());
		expect(fs.readdirSync(path.dirname(openCodeJson())).filter((f) => f.endsWith(".tmp"))).toEqual(
			[],
		);
	});

	it("migrates Claude ~/.claude.json env entries", async () => {
		const text = `${JSON.stringify({ mcpServers: { ctx: { command: "npx", args: ["x"], env: { TOKEN: VALUE } } }, other: 1 }, null, 2)}\n`;
		write(claudeJson(), text);
		const { inlineSecrets } = await importMcp(home());
		const res = await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });
		expect(res.moved).toEqual(["MCP_CTX_TOKEN"]);
		const doc = JSON.parse(fs.readFileSync(claudeJson(), "utf8"));
		expect(doc.mcpServers.ctx.env.TOKEN).toBe("${MCP_CTX_TOKEN}");
		expect(doc.other).toBe(1);
		expect(await getSecret("MCP_CTX_TOKEN", ctx)).toBe(VALUE);
	});

	it("is idempotent: a second run touches nothing", async () => {
		write(openCodeJson(), openCodeConfig());
		const first = await importMcp(home());
		await migrateInlineSecrets(first.inlineSecrets, { home: home(), ctx, backupRoot });
		const bytes = fs.readFileSync(openCodeJson());
		const storeBytes = fs.readFileSync(path.join(fx.repoDir, "policy", "secrets.enc.yaml"));

		// Even a stale finding list must not re-run the move.
		const res = await migrateInlineSecrets(first.inlineSecrets, { home: home(), ctx, backupRoot });
		expect(res.moved).toEqual([]);
		expect(res.failed).toEqual([]);
		expect(res.skipped).toEqual([{ name: NAME, reason: "already a reference" }]);
		expect(fs.readFileSync(openCodeJson()).equals(bytes)).toBe(true);
		expect(
			fs.readFileSync(path.join(fx.repoDir, "policy", "secrets.enc.yaml")).equals(storeBytes),
		).toBe(true);
		const again = await importMcp(home());
		expect(again.inlineSecrets).toEqual([]);
	});

	it("fails on a collision with a different stored value and leaves the file alone", async () => {
		await setSecret(NAME, "synthetic-other-value-1234567890abcdef", ctx);
		write(openCodeJson(), openCodeConfig());
		const before = fs.readFileSync(openCodeJson());
		const { inlineSecrets } = await importMcp(home());
		const res = await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });
		expect(res.moved).toEqual([]);
		expect(res.failed).toEqual([
			{ name: NAME, reason: "collision: store holds a different value" },
		]);
		expect(fs.readFileSync(openCodeJson()).equals(before)).toBe(true);
		expect(await getSecret(NAME, ctx)).toBe("synthetic-other-value-1234567890abcdef");
		expect(fs.existsSync(backupRoot)).toBe(false);
	});

	it("rewrites when the store already holds the identical value", async () => {
		await setSecret(NAME, VALUE, ctx);
		write(openCodeJson(), openCodeConfig());
		const { inlineSecrets } = await importMcp(home());
		const res = await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });
		expect(res.moved).toEqual([NAME]);
		expect(fs.readFileSync(openCodeJson(), "utf8")).not.toContain(VALUE);
	});

	it("fails when an environment variable would shadow the store", async () => {
		process.env[NAME] = "synthetic-env-value-abcdef0123456789";
		write(openCodeJson(), openCodeConfig());
		const before = fs.readFileSync(openCodeJson());
		const { inlineSecrets } = await importMcp(home());
		const res = await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });
		expect(res.failed).toEqual([
			{ name: NAME, reason: "an environment variable of that name would shadow the store" },
		]);
		expect(fs.readFileSync(openCodeJson()).equals(before)).toBe(true);
	});

	it("leaves the file untouched when the store is unavailable, and keeps going", async () => {
		write(openCodeJson(), openCodeConfig());
		write(
			claudeJson(),
			`${JSON.stringify({ mcpServers: { ctx: { command: "npx", env: { TOKEN: VALUE } } } })}\n`,
		);
		const before = [fs.readFileSync(openCodeJson()), fs.readFileSync(claudeJson())];
		const { inlineSecrets } = await importMcp(home());
		expect(inlineSecrets).toHaveLength(2);
		const noSops = fs.mkdtempSync(path.join(os.tmpdir(), "no-sops-"));
		process.env.PATH = noSops;
		let res: Awaited<ReturnType<typeof migrateInlineSecrets>>;
		try {
			res = await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });
		} finally {
			process.env.PATH = savedPath;
			fs.rmSync(noSops, { recursive: true, force: true });
		}
		expect(res.moved).toEqual([]);
		expect(res.failed).toHaveLength(2);
		for (const f of res.failed) expect(f.reason).toBe("secret store unavailable (sops not found)");
		expect(fs.readFileSync(openCodeJson()).equals(before[0] as Buffer)).toBe(true);
		expect(fs.readFileSync(claudeJson()).equals(before[1] as Buffer)).toBe(true);
	});

	it("fails an item without touching its file when the store rejects the write", async () => {
		fs.rmSync(path.join(fx.repoDir, RECIPIENTS_FILE));
		write(openCodeJson(), openCodeConfig());
		const before = fs.readFileSync(openCodeJson());
		const { inlineSecrets } = await importMcp(home());
		const res = await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });
		expect(res.failed).toEqual([{ name: NAME, reason: "store write failed (SecretsError)" }]);
		expect(fs.readFileSync(openCodeJson()).equals(before)).toBe(true);
	});

	it("skips secrets it cannot locate as structured env entries, with a reason", async () => {
		const argText = `${JSON.stringify({ mcpServers: { a: { command: "npx", args: ["--api-key", VALUE] } } })}\n`;
		write(claudeJson(), argText);
		const { inlineSecrets } = await importMcp(home());
		expect(inlineSecrets.length).toBeGreaterThan(0);
		const res = await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });
		expect(res.moved).toEqual([]);
		expect(res.skipped.length).toBe(inlineSecrets.length);
		expect(res.skipped[0]?.reason).toBe("not a plain env entry; left in place for manual review");
		expect(fs.readFileSync(claudeJson(), "utf8")).toBe(argText);
		expect(JSON.stringify(res)).not.toContain(VALUE);
	});

	it("leaves Codex TOML in place: it cannot read env references", async () => {
		const codex = path.join(process.env.CODEX_HOME ?? "", "config.toml");
		const toml = `[mcp_servers.ctx]\ncommand = "npx"\n[mcp_servers.ctx.env]\nTOKEN = "${VALUE}"\n`;
		write(codex, toml);
		try {
			const { inlineSecrets } = await importMcp(home());
			const res = await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });
			expect(res.moved).toEqual([]);
			expect(res.skipped).toEqual([
				{
					name: "MCP_CTX_TOKEN",
					reason: "harness cannot read env references; value stays machine-local",
				},
			]);
			expect(fs.readFileSync(codex, "utf8")).toBe(toml);
			expect(repoHasValue(VALUE)).toBe(false);
		} finally {
			fs.rmSync(codex, { force: true });
		}
	});

	it("treats an empty env var as not shadowing, like getSecret", async () => {
		process.env[NAME] = "";
		write(openCodeJson(), openCodeConfig());
		const { inlineSecrets } = await importMcp(home());
		const res = await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });
		expect(res.moved).toEqual([NAME]);
	});

	it("does not report moved when the value exists only in the local fallback file", async () => {
		// the store is written, so the local-only value must not short-circuit it
		const local = path.join(getStateDir(), "secrets.local.yaml");
		write(local, `${NAME}: ${VALUE}\n`, 0o600);
		write(openCodeJson(), openCodeConfig());
		const { inlineSecrets } = await importMcp(home());
		const res = await migrateInlineSecrets(inlineSecrets, { home: home(), ctx, backupRoot });
		expect(res.moved).toEqual([NAME]);
		expect(fs.existsSync(path.join(fx.repoDir, "policy", "secrets.enc.yaml"))).toBe(true);
		fs.rmSync(local, { force: true });
		expect(await getSecret(NAME, ctx)).toBe(VALUE);
	});

	it("flags servers whose names slugify to the same id as ambiguous", async () => {
		const text = `${JSON.stringify({ mcpServers: { "My Server": { command: "x", env: { TOKEN: VALUE } }, "my-server": { command: "y", env: { TOKEN: VALUE } } } })}\n`;
		write(claudeJson(), text);
		const res = await migrateInlineSecrets(
			[{ server: "my-server", key: "TOKEN", source: ".claude.json" }],
			{ home: home(), ctx, backupRoot },
		);
		expect(res.moved).toEqual([]);
		expect(res.failed).toHaveLength(1);
		expect(res.failed[0]?.reason).toMatch(/^ambiguous/);
		expect(fs.readFileSync(claudeJson(), "utf8")).toBe(text);
	});

	it("skips findings whose file or server is gone", async () => {
		const res = await migrateInlineSecrets(
			[
				{ server: "ghost", key: "TOKEN", source: ".claude.json" },
				{ server: "ghost", key: "TOKEN", source: "elsewhere/other.json" },
			],
			{ home: home(), ctx, backupRoot },
		);
		expect(res.moved).toEqual([]);
		expect(res.skipped.map((s) => s.reason)).toEqual([
			"source file not found",
			"unknown source file",
		]);
	});
});

describe.skipIf(!haveTools)("policy import wiring", () => {
	let lines: string[];
	let errs: string[];
	let savedExit: typeof process.exitCode;

	async function runImport(...extra: string[]): Promise<void> {
		const program = new Command();
		program.exitOverride();
		registerPolicyCommand(program, {
			out: (l) => void lines.push(l),
			err: (m) => void errs.push(m),
			lockTimeoutMs: 50,
		});
		await program.parseAsync(["policy", "import", "--repo", fx.repoDir, ...extra], {
			from: "user",
		});
	}

	beforeEach(() => {
		lines = [];
		errs = [];
		savedExit = process.exitCode;
		process.exitCode = undefined;
	});
	afterEach(() => {
		process.exitCode = savedExit;
	});

	it("import without --move-secrets only reports the name and changes nothing", async () => {
		write(openCodeJson(), openCodeConfig());
		const before = fs.readFileSync(openCodeJson());
		await runImport();
		expect(process.exitCode).toBe(0);
		expect(fs.readFileSync(openCodeJson()).equals(before)).toBe(true);
		expect(await getSecret(NAME, ctx)).toBeUndefined();
		expect(lines.join("\n")).toContain(NAME);
		expect(lines.join("\n")).toContain("--move-secrets");
		expect([...lines, ...errs].join("\n")).not.toContain(VALUE);
		expect(fs.existsSync(backupRoot)).toBe(false);
	});

	it("import --move-secrets moves the key, records only the name in import-report.json, exits 0", async () => {
		write(openCodeJson(), openCodeConfig());
		await runImport("--move-secrets");

		expect(process.exitCode).toBe(0);
		expect(fs.readFileSync(openCodeJson(), "utf8")).toContain("{env:MCP_CONTEXT7_API_KEY}");
		expect(await getSecret(NAME, ctx)).toBe(VALUE);
		expect(lines.join("\n")).toContain("export MCP_CONTEXT7_API_KEY");
		expect(lines.join("\n")).toContain(path.join(getStateDir(), "backups", "policy"));
		const reportText = fs.readFileSync(
			path.join(fx.repoDir, "policy", "import-report.json"),
			"utf8",
		);
		expect(reportText).toContain(NAME);
		expect(reportText).not.toContain(VALUE);
		expect(JSON.parse(reportText).secrets.moved).toEqual([NAME]);
		expect(lines.join("\n")).toContain(NAME);
		expect([...lines, ...errs].join("\n")).not.toContain(VALUE);
		expect(repoHasValue(VALUE)).toBe(false);
	});

	it("a failed item exits 1, names it without the value, and keeps the file", async () => {
		fs.rmSync(path.join(fx.repoDir, RECIPIENTS_FILE));
		write(openCodeJson(), openCodeConfig());
		const before = fs.readFileSync(openCodeJson());
		await runImport("--move-secrets");

		expect(process.exitCode).toBe(1);
		expect(fs.readFileSync(openCodeJson()).equals(before)).toBe(true);
		const reportText = fs.readFileSync(
			path.join(fx.repoDir, "policy", "import-report.json"),
			"utf8",
		);
		expect(JSON.parse(reportText).secrets.failed[0].name).toBe(NAME);
		expect([reportText, ...lines, ...errs].join("\n")).not.toContain(VALUE);
		expect(errs.join("\n") + lines.join("\n")).toContain(NAME);
	});

	it("handlePolicyImport without any inline secret leaves the report free of a secrets key", async () => {
		const res = await handlePolicyImport({ repoDir: fx.repoDir });
		expect(res.secrets).toEqual({ moved: [], failed: [], skipped: [] });
		const saved = JSON.parse(
			fs.readFileSync(path.join(fx.repoDir, "policy", "import-report.json"), "utf8"),
		);
		expect(saved.secrets).toBeUndefined();
	});
});
