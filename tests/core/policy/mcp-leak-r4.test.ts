import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importMcp } from "../../../src/core/policy/mcp.js";
import {
	envRefsIn,
	type SecretCtx,
	scrubArgs,
	scrubUrl,
} from "../../../src/core/policy/mcp-scrub.js";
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

async function claude(mcpServers: unknown): Promise<void> {
	const file = path.join(fx.home, ".claude.json");
	await fs.writeFile(file, JSON.stringify({ mcpServers }));
}

describe("round-4 scrub leaks", () => {
	const cases: Array<[string, string[], string]> = [
		["base64 after --api-key", ["--api-key", "dGVzdHNlY3JldA=="], "dGVzdHNlY3JldA"],
		["= value after --password", ["--password", "ab=cdSECRETx"], "cdSECRETx"],
		["dash value after --password", ["--password", "-secretvalue"], "secretvalue"],
		["-token=", ["-token=hunter2pass"], "hunter2pass"],
		["-secret=", ["-secret=opensesame1"], "opensesame1"],
		["-password=", ["-password=hunter3pass"], "hunter3pass"],
		["-auth=", ["-auth=authsecret99"], "authsecret99"],
		["--api-key=a=b", ["--api-key=zz=SECRETtail"], "SECRETtail"],
		["--auth= json", ['--auth={"value":"jsonhunter"}'], "jsonhunter"],
		["API_TOKEN= json", ['API_TOKEN={"v":"envjsonpw"}'], "envjsonpw"],
		[
			"header ref+literal",
			["--header", `X-Api-Key: ${ref("A")}literalsecretvalue`],
			"literalsecretvalue",
		],
		[
			"bearer ref+literal",
			["--header", `Authorization: Bearer ${ref("A")}literalbearertail`],
			"literalbearertail",
		],
		[
			"inline bearer ref+literal",
			[`sh -c "curl -H 'Authorization: Bearer ${ref("A")}tailsecretx'"`],
			"tailsecretx",
		],
		["--pwd", ["--pwd", "hunter2hunter2"], "hunter2hunter2"],
		["--pw", ["--pw", "pwsecretvalue"], "pwsecretvalue"],
		["--pat", ["--pat", "patsecretvalue"], "patsecretvalue"],
		["--bearer", ["--bearer", "bearersecretval"], "bearersecretval"],
		["--dsn", ["--dsn", "postgres-dsn-secret"], "postgres-dsn-secret"],
		["--connection-string", ["--connection-string", "Server=x;Pwd=plain"], "Pwd=plain"],
	];
	for (const [name, args, secret] of cases) {
		it(`scrubs ${name}`, () => {
			expect(scrub(args)).not.toContain(secret);
		});
	}

	it("keeps benign flags and refs", () => {
		expect(scrub(["--port", "8080", "--name=x"])).toContain("--name=x");
		expect(scrub(["--password", ref("P")])).toContain(ref("P"));
		expect(scrub(["--header", "Accept: application/json"])).toContain("Accept: application/json");
		expect(scrub([`{env:DATA_DIR}/x`])).toContain("{env:DATA_DIR}/x");
		expect(scrub(["--mode", "fast"])).toContain("fast");
		expect(scrub(["--header", `X-Trace: ${ref("A")}-x`])).toContain(ref("A"));
	});

	it("scrubs non-sensitive header with ref plus secret-looking remainder", () => {
		expect(scrub(["--header", `X-Trace: ${ref("A")}sk-abcdefghijkl`])).not.toContain("sk-abcdef");
	});

	it("treats -eNAME=v as env assign only for uppercase names", () => {
		expect(scrub(["-eAPI_KEY=abc12345def"])).not.toContain("abc12345def");
		expect(scrub(["-eMODE=fast"])).toContain("-eMODE=fast");
	});

	it("does not read %E0% as an env ref and ignores $ inside words", () => {
		expect(envRefsIn("https://h/%E0%A4%A/x")).toEqual([]);
		expect(envRefsIn("a %HOME% b")).toEqual(["HOME"]);
		expect(envRefsIn("AB$CDEFG")).toEqual([]);
		expect(envRefsIn("x $HOME y")).toEqual(["HOME"]);
		expect(envRefsIn(`${ref("A")} {env:B}`)).toEqual(["A", "B"]);
	});

	it("preserves host ref case in rebuilt URLs", () => {
		const out = scrubUrl(`https://${ref("MyHost")}/mcp?x=1`, ctx());
		expect(out).toBe(`https://${ref("MyHost")}/mcp`);
	});
});

describe("round-4 importMcp leaks", () => {
	it("never lets secret fragments reach env, unmapped or any output", async () => {
		await claude({
			a: {
				command: "run",
				args: [
					"--token",
					"AB$CDEFG",
					"--password=Pa$ZzSecretTail",
					"Tr0ub4dor$Horse",
					"--x",
					"Pass$WORD99",
				],
			},
			b: { type: "http", url: "https://u:pa$Secretx@h.example/m" },
			c: { command: "run", args: ["--password=Pass$WORDXX99"] },
			d: { command: "run", args: ["-token=hunter2pass", `--auth={"value":"jsonhunter"}`] },
		});
		const r = await importMcp(fx.home, { now: new Date("2026-12-01T00:00:00Z") });
		const full = JSON.stringify(r);
		for (const s of ["CDEFG", "ZzSecretTail", "Secretx", "WORDXX99", "hunter2pass", "jsonhunter"]) {
			expect(full, s).not.toContain(s);
		}
		// Plain (non-credential-flag) args are kept verbatim, but fragments must not become names.
		const names = JSON.stringify({
			env: r.servers.map((x) => x.env),
			unmapped: r.unmapped,
			conflicts: r.conflicts,
			inlineSecrets: r.inlineSecrets,
		});
		for (const s of ["Horse", "WORD99"]) expect(names, s).not.toContain(s);
		for (const srv of r.servers)
			expect(srv.env.every((e) => !/WORD99|WORDXX|CDEFG/.test(e))).toBe(true);
	});

	it("still records real env references", async () => {
		await claude({ e: { command: "run", args: ["--k", ref("REAL_ONE"), "$REAL_TWO"] } });
		const r = await importMcp(fx.home, { now: new Date("2026-12-01T00:00:00Z") });
		expect(r.servers[0]?.env).toEqual(expect.arrayContaining(["REAL_ONE", "REAL_TWO"]));
	});
});
