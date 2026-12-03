import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importMcp } from "../../../src/core/policy/mcp.js";
import { type SecretCtx, scrubArgs } from "../../../src/core/policy/mcp-scrub.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const ENV_KEYS = ["CODEX_HOME", "XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR"] as const;
const savedEnv: Record<string, string | undefined> = {};
let fx: SyncFixture;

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

const ctx = (): SecretCtx => ({ id: "srv", source: "s", secrets: [], placeholders: [] });
const ref = (n: string): string => ["$", "{", n, "}"].join("");
const scrub = (args: string[]): string => JSON.stringify(scrubArgs(args, ctx()).args);
const now = new Date("2026-12-01T00:00:00Z");

describe("round-5 scrub leaks", () => {
	const cases: Array<[string, string[], string]> = [
		["bash -c quoted flag", ["bash -c 'tool --api-key sekret1'"], "sekret1"],
		["sh -c split quoted flag", ["sh", "-c 'tool --api-key sekret1'"], "sekret1"],
		["double-quoted nested password", [`x -c "tool --password hunter2x"`], "hunter2x"],
		["non-sensitive flag quoted payload", ["x --run 'tool --token hunter2x'"], "hunter2x"],
		["assign after double quote", [`sh -c "API_KEY=hunter2x node s.js"`], "hunter2x"],
		["assign after single quote", ["x -c 'TOKEN=hunter2x run'"], "hunter2x"],
		["assign in bare quoted arg", [`"API_KEY=hunter2x node s.js"`], "hunter2x"],
		["--passphrase", ["--passphrase", "correcthorse"], "correcthorse"],
		["--creds", ["--creds", "credsecretv"], "credsecretv"],
		["--cred=", ["--cred=credsecretv"], "credsecretv"],
		["nested quotes twice", [`a -x "b -y 'c --token deepsecret1'"`], "deepsecret1"],
	];
	for (const [name, args, secret] of cases) {
		it(`scrubs ${name}`, () => {
			expect(scrub(args)).not.toContain(secret);
		});
	}

	it("keeps benign quoted payloads", () => {
		expect(scrub(["x --run 'tool --port 80'"])).toContain("tool --port 80");
	});

	it("gives duplicate placeholders distinct names", () => {
		const c = ctx();
		const out = scrubArgs(["--token", "aaa", "--token", "bbb"], c).args;
		expect(out[1]).not.toBe(out[3]);
		expect(new Set(c.placeholders).size).toBe(c.placeholders.length);
	});
});

describe("round-5 importMcp", () => {
	it("always reports rejected names as ENTRY/HEADER, never raw text", async () => {
		await fs.mkdir(path.join(fx.home, ".codex"), { recursive: true });
		await fs.writeFile(
			path.join(fx.home, ".codex", "config.toml"),
			[
				"[mcp_servers.cx]",
				'command = "run"',
				'bearer_token_env_var = "hunter2pass"',
				'env_vars = ["MySecretPw1"]',
				"[mcp_servers.cx.env_http_headers]",
				'X-Thing = "Hunter3word"',
				"",
			].join("\n"),
		);
		const r = await importMcp(fx.home, { now });
		const full = JSON.stringify(r);
		for (const s of ["hunter2pass", "MySecretPw1", "Hunter3word"]) {
			expect(full, s).not.toContain(s);
		}
		expect(r.unmapped.join("\n")).toMatch(/ENTRY\d|HEADER\d/);
	});

	it("notes a dropped env reference by name only", async () => {
		await fs.writeFile(
			path.join(fx.home, ".claude.json"),
			JSON.stringify({
				mcpServers: { a: { command: "run", env: { API_KEY: ref("OPENAI_KEY") } } },
			}),
		);
		const r = await importMcp(fx.home, { now });
		expect(r.unmapped.join("\n")).toContain("OPENAI_KEY");
	});
});
