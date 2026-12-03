import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importMcp } from "../../../src/core/policy/mcp.js";
import { type SecretCtx, scrubArgs, scrubCommand } from "../../../src/core/policy/mcp-scrub.js";

const ctx = (): SecretCtx => ({ id: "srv", source: "s", secrets: [], placeholders: [] });
const args = (a: string[]): string => JSON.stringify(scrubArgs(a, ctx()).args);
const cmd = (c: string): string => scrubCommand(c, ctx());
const S = "hunter2x";
const ref = (n: string): string => ["$", "{", n, "}"].join("");

describe("issue #446: bounded time on backslash runs", () => {
	const run = "\\".repeat(100_000);
	const shapes: Array<[string, string]> = [
		["bare run", run],
		["run then quote", `${run}"`],
		["run then json key", `${run}"apiKey${run}":`],
		["quote then run", `"${run}`],
		["assign then run", `--x=${run}"`],
		["escaped quote run", `x ${run}"a${run}"`],
		["flag then run", `--token ${run}`],
	];
	for (const [name, text] of shapes) {
		it(`scrubs ${name} in well under 1s`, () => {
			const t0 = performance.now();
			args([text]);
			cmd(text);
			expect(performance.now() - t0).toBeLessThan(1000);
		});
	}
});

describe("issue #446: leak forms", () => {
	const cases: Array<[string, () => string]> = [
		["quoted flag, quoted value", () => cmd(`tool '--token' '${S}'`)],
		["quoted flag, bare value", () => cmd(`tool "--token" ${S}`)],
		["flag with attached quoted value", () => cmd(`tool --token"${S}"`)],
		["flag with attached quoted value (arg)", () => args([`--token"${S}"`])],
		["ANSI-C value in text", () => cmd(`tool --api-key=$'${S}'`)],
		["ANSI-C value in arg", () => args([`--api-key=$'${S}'`])],
		["Windows switch in text", () => cmd(`tool /password:${S}`)],
		["Windows switch as arg", () => args([`/password:${S}`])],
		["ref plus literal arg", () => args([`\${A}${S}${S}${S}1`])],
		["flag then $VAR_suffix", () => args(["--token", `$HOME_${S}`])],
		["flag then $VAR_suffix in text", () => cmd(`tool --token $HOME_${S}`)],
		["unquoted nested JSON", () => cmd(`run --cfg {"auth":{"p":"${S}"}}`)],
		["unquoted nested JSON array", () => cmd(`run --cfg {"tokens":["${S}"]}`)],
	];
	for (const [name, f] of cases) {
		it(`scrubs ${name}`, () => {
			expect(f()).not.toContain(S);
		});
	}

	it("keeps benign look-alikes", () => {
		expect(cmd("tool --port 80 --name x")).toBe("tool --port 80 --name x");
		expect(args([`${ref("HOME")}/projects/app`])).toContain(`${ref("HOME")}/projects/app`);
		expect(args(["--token", ref("MY_TOKEN")])).toContain(ref("MY_TOKEN"));
		expect(cmd("cd /usr/local/bin")).toBe("cd /usr/local/bin");
		expect(cmd(`run --cfg {"port":{"n":1}}`)).toContain(`"port":{"n":1}`);
	});
});

describe("issue #446: reporting and ordering", () => {
	const saved = { ...process.env };
	afterEach(() => {
		for (const k of ["CODEX_HOME", "XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR"]) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	});
	const mk = async (files: Record<string, unknown>): Promise<string> => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-446-"));
		for (const [f, v] of Object.entries(files)) {
			await fs.mkdir(path.dirname(path.join(home, f)), { recursive: true });
			await fs.writeFile(path.join(home, f), JSON.stringify(v));
		}
		process.env.CODEX_HOME = path.join(home, ".codex");
		process.env.XDG_CONFIG_HOME = path.join(home, ".config");
		process.env.PI_CODING_AGENT_DIR = path.join(home, ".pi", "agent");
		return home;
	};

	it("reports an env key that fails EnvName by its safe form, not the raw key", async () => {
		const home = await mk({
			".claude.json": { mcpServers: { s: { command: "srv", env: { "my-key": "fake-value" } } } },
		});
		const r = await importMcp(home);
		expect(r.inlineSecrets.map((x) => x.key)).toEqual(["env:ENTRY0"]);
	});

	it("reports a same-name conflict even when the first definition merged elsewhere", async () => {
		const home = await mk({
			".claude.json": { mcpServers: { foo: { command: "srv" } } },
			".config/opencode/opencode.json": { mcp: { bar: { type: "local", command: ["srv"] } } },
			".pi/agent/mcp.json": { mcpServers: { bar: { command: "other" } } },
		});
		const r = await importMcp(home);
		expect(r.servers.map((s) => s.id)).toEqual(["foo"]);
		expect(r.conflicts.some((c) => c.startsWith("bar:"))).toBe(true);
	});
});

describe("issue #446 review round 1", () => {
	const P = (n: string): string => ref(`MCP_SRV_${n}`);

	it("does not re-scrub the placeholder left by nested JSON redaction", () => {
		const c = ctx();
		expect(scrubCommand(`run --cfg {"auth":{"p":"${S}"}}`, c)).toBe(
			`run --cfg {"auth":${P("AUTH")}}`,
		);
		expect(c.secrets).toHaveLength(1);
		expect(c.placeholders).toEqual(["MCP_SRV_AUTH"]);
	});

	for (const k of [9, 10, 100, 5000]) {
		it(`fails closed for ${k} backslashes before a quote`, () => {
			const bs = "\\".repeat(k);
			expect(cmd(`{"password":${bs}"${S}"}`)).not.toContain(S);
			expect(cmd(`${bs}"password${bs}":${bs}"${S}${bs}"`)).not.toContain(S);
			expect(cmd(`{"auth":${bs}{"p":"${S}"}}`)).not.toContain(S);
		});
	}

	const exact: Array<[string, string, string]> = [
		[`tool '--token'=${S}`, `tool '--token'=${P("TOKEN")}`, "quoted flag, eq, bare"],
		[`tool "--token"=${S}`, `tool "--token"=${P("TOKEN")}`, "dq flag, eq, bare"],
		[`tool "--api-key"='${S}'`, `tool "--api-key"='${P("API_KEY")}'`, "dq flag, eq, sq value"],
		[`tool "--token"="${S}"`, `tool "--token"="${P("TOKEN")}"`, "dq flag, eq, dq value"],
		[`tool --token $'${S}'`, `tool --token "${P("TOKEN")}"`, "ANSI-C after flag"],
		[`tool --api-key=$'${S}'`, `tool --api-key="${P("API_KEY")}"`, "ANSI-C after eq"],
	];
	for (const [input, out, name] of exact) {
		it(`scrubs ${name} exactly`, () => {
			const c = ctx();
			expect(scrubCommand(input, c)).toBe(out);
			expect(c.secrets).toHaveLength(1);
			expect(c.placeholders).toHaveLength(1);
		});
	}
});

describe("issue #446 review round 2", () => {
	const B = "\\".repeat(100_000);
	const timed: Array<[string, string]> = [
		["sensitive value, backslash run", `x {"password":${B}"abc"}`],
		["sensitive value, runs both sides", `{"password":${B}"${B}"}`],
		["sensitive value, unclosed", `{"password":${B}"hunter22xx"`],
		["long alphanumeric run", "b".repeat(100_000)],
		["long scheme-like run", `${"a".repeat(100_000)}:/`],
		["long digit run", "1".repeat(100_000)],
		["long dash run", "-".repeat(100_000)],
		["long dash-word run", "--a".repeat(50_000)],
		["long space run", " ".repeat(100_000)],
		["long quote run", '"'.repeat(100_000)],
		["long apostrophe run", "'".repeat(100_000)],
		["long colon run", ":".repeat(100_000)],
		["long slash run", "/a".repeat(50_000)],
		["long equals run", "a=".repeat(50_000)],
		["long brace run", "{".repeat(100_000)],
		["long bracket run", '{"auth":'.concat("[".repeat(100_000))],
		["repeated key run", '"auth":'.repeat(20_000)],
		["header-like run", "a:".repeat(50_000)],
		["bearer run", `Bearer${" ".repeat(100_000)}`],
		["unclosed dq assigns", 'a="'.repeat(30_000)],
		["escaped quote pairs", 'a=\\"b '.repeat(20_000)],
		["unclosed sq flags", "--a '".repeat(30_000)],
		["dollar run", "$".repeat(100_000)],
		["percent run", "%a".repeat(50_000)],
	];
	for (const [name, text] of timed) {
		it(`scrubs ${name} in under 1s`, () => {
			const t0 = performance.now();
			cmd(text);
			args([text]);
			args(["--x", text]);
			expect(performance.now() - t0).toBeLessThan(1000);
		});
	}

	it("keeps Unix path pairs and still scrubs Windows switches", () => {
		const c = ctx();
		const out = scrubArgs(["run", "-v", "/secrets:/run/secrets", "img"], c).args;
		expect(out).toEqual(["run", "-v", "/secrets:/run/secrets", "img"]);
		expect(cmd("docker -v /keys:/keys img")).toBe("docker -v /keys:/keys img");
		expect(c.secrets).toHaveLength(0);
		expect(cmd(`tool /password:${S}`)).not.toContain(S);
		expect(args([`/password:${S}`])).not.toContain(S);
	});
});

describe("issue #446 round 4: equals-form reference names", () => {
	it("scrubs --token=$HOME_secret in args and commands", () => {
		expect(args(["--token=$HOME_hunter2x"])).not.toContain("hunter2x");
		expect(cmd("tool --token=$HOME_hunter2x")).not.toContain("hunter2x");
		expect(cmd("tool --token=${HOME_hunter2x}")).not.toContain("hunter2x");
		expect(cmd("tool token=$HOME_hunter2x")).not.toContain("hunter2x");
	});
	it("keeps upper-case env references in equals form", () => {
		expect(args(["--token=$API_TOKEN"])).toContain("$API_TOKEN");
		expect(cmd(`tool --token=${ref("API_TOKEN")}`)).toContain(ref("API_TOKEN"));
		expect(cmd("tool token=$API_TOKEN")).toContain("$API_TOKEN");
	});
	it("stays linear on adversarial equals-form input", () => {
		const t0 = performance.now();
		const big = `--token=$${"A".repeat(100_000)}`;
		args([big]);
		cmd(`tool ${big} token=$${"a".repeat(100_000)}`);
		expect(performance.now() - t0).toBeLessThan(1000);
	});
});

describe("issue #446 round 5: non-env reference names under sensitive keys", () => {
	const leaks: Array<[string, string]> = [
		["json arg", args(['{"password":"$HOME_hunter2x"}'])],
		["flag json arg", args(["--cfg", '{"password":"$HOME_hunter2x"}'])],
		["inline json", cmd('run {"password":$HOME_hunter2x}')],
		["-H arg", args(["-H", "Authorization: Bearer $HOME_hunter2x"])],
		["inline header", cmd('curl -H "X-Api-Key: $HOME_hunter2x"')],
	];
	for (const [name, out] of leaks) {
		it(`scrubs ${name}`, () => expect(out).not.toContain("hunter2x"));
	}
	it("keeps upper-case references", () => {
		expect(args(['{"password":"$API_TOKEN"}'])).toContain("$API_TOKEN");
		expect(cmd('run {"password":$API_TOKEN}')).toContain("$API_TOKEN");
		expect(args(["-H", "Authorization: Bearer $API_TOKEN"])).toContain("$API_TOKEN");
		expect(cmd('curl -H "X-Api-Key: $API_TOKEN"')).toContain("$API_TOKEN");
		expect(cmd(`curl -H "X-Api-Key: ${ref("API_TOKEN")}"`)).toContain(ref("API_TOKEN"));
	});
	it("stays linear on adversarial header and json input", () => {
		const t0 = performance.now();
		const x = `"X-Api-Key: $${"A".repeat(100_000)}`;
		cmd(`curl -H ${x}`);
		args(["-H", `Authorization: Bearer $${"a".repeat(100_000)}`]);
		cmd(`{"password":$${"a".repeat(100_000)}`);
		expect(performance.now() - t0).toBeLessThan(1000);
	});
});

describe("issue #455: free-text Bearer keeps only upper-case env refs", () => {
	it("scrubs a lower-case reference", () => {
		expect(cmd("curl -H 'Bearer ${my_token}'")).not.toContain("my_token");
	});
	it("scrubs a mixed-prefix reference", () => {
		expect(cmd("x Bearer $HOME_x")).not.toContain("HOME_x");
	});
	it("keeps an upper-case reference", () => {
		expect(cmd("x Bearer ${API_TOKEN}")).toContain("${API_TOKEN}");
	});
});
