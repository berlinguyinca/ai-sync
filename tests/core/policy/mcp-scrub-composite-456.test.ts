import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { importMcp } from "../../../src/core/policy/mcp.js";
import { type SecretCtx, scrubArgs, scrubCommand } from "../../../src/core/policy/mcp-scrub.js";

const ctx = (): SecretCtx => ({ id: "srv", source: "s", secrets: [], placeholders: [] });
const args = (a: string[]): string => JSON.stringify(scrubArgs(a, ctx()).args);
const ref = (n: string): string => ["$", "{", n, "}"].join("");

describe("issue #456: composite header references need every name upper-case", () => {
	const leaks: Array<[string, string[]]> = [
		["-H bearer lower pair", ["-H", `Authorization: Bearer ${ref("a")}${ref("b")}`]],
		["-H api key mixed pair", ["-H", `X-Api-Key: ${ref("a")}${ref("B")}`]],
		["inline bearer lower pair", [`curl -H "Authorization: Bearer ${ref("a")}${ref("b")}"`]],
		["inline api key mixed pair", [`curl -H "X-Api-Key: ${ref("a")}${ref("B")}"`]],
	];
	for (const [name, a] of leaks) {
		it(`scrubs ${name}`, () => {
			const out = args(a);
			expect(out).not.toContain(ref("a"));
			expect(out).not.toContain(ref("b"));
		});
	}

	it("scrubs each inline header independently, keeping scheme and the other header", () => {
		const bad = `curl -H "Authorization: Bearer ${ref("a")}${ref("b")}" -H "X-Api-Key: ${ref("A")}${ref("B")}"`;
		const out = scrubCommand(bad, ctx());
		expect(out).toContain(`-H "X-Api-Key: ${ref("A")}${ref("B")}"`);
		expect(out).not.toContain(ref("a"));
		expect(out).toMatch(/-H "Authorization: Bearer \$\{MCP_SRV_[A-Z_0-9]+\}"/);
		const reversed = `curl -H "X-Api-Key: ${ref("A")}${ref("B")}" -H "Authorization: Bearer ${ref("a")}${ref("b")}"`;
		expect(scrubCommand(reversed, ctx())).toContain(`-H "X-Api-Key: ${ref("A")}${ref("B")}"`);
		const safe = `curl -H "Authorization: Bearer ${ref("A")}${ref("B")}" -H "X-Api-Key: ${ref("A")}${ref("B")}"`;
		expect(scrubCommand(safe, ctx())).toBe(safe);
		const single = `curl -H 'Authorization: Bearer ${ref("a")}${ref("b")}' -H 'X-Foo: 1'`;
		expect(scrubCommand(single, ctx())).toContain("-H 'X-Foo: 1'");
	});

	it("keeps upper-case composites and lone references", () => {
		expect(args(["-H", `Authorization: Bearer ${ref("A")}${ref("B")}`])).toContain(
			`${ref("A")}${ref("B")}`,
		);
		expect(args(["-H", `X-Api-Key: ${ref("A")}-${ref("B")}`])).toContain(`${ref("A")}-${ref("B")}`);
		expect(args(["-H", `X-Api-Key: ${ref("API_TOKEN")}`])).toContain(ref("API_TOKEN"));
		expect(args([`curl -H "X-Api-Key: ${ref("A")}${ref("B")}"`])).toContain(
			`${ref("A")}${ref("B")}`,
		);
	});

	it("leaves structured importMcp headers with an upper-case reference unaffected", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-456-"));
		const saved = { ...process.env };
		try {
			await fs.writeFile(
				path.join(home, ".claude.json"),
				JSON.stringify({
					mcpServers: {
						srv: {
							type: "http",
							url: "https://h.example/mcp",
							headers: { "X-Api-Key": ref("API_KEY") },
						},
					},
				}),
			);
			process.env.CODEX_HOME = path.join(home, ".codex");
			process.env.XDG_CONFIG_HOME = path.join(home, ".config");
			process.env.PI_CODING_AGENT_DIR = path.join(home, ".pi", "agent");
			const r = await importMcp(home);
			expect(r.servers[0]?.env).toEqual(["API_KEY"]);
			expect(r.inlineSecrets).toHaveLength(0);
		} finally {
			for (const k of ["CODEX_HOME", "XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR"]) {
				if (saved[k] === undefined) delete process.env[k];
				else process.env[k] = saved[k];
			}
			await fs.rm(home, { recursive: true, force: true });
		}
	});
});

describe("issue #456 round 3: quote-glued tails and =-joined headers never leak", () => {
	const bs = "\\";
	const dq = '"';
	const secrets = ["hunter2xyz", "tailhunter2xyz", "SECRETXYZ", "abctail"];
	const leaky: Array<[string, string]> = [
		[
			"-H dq escaped quote",
			`curl -H "Authorization: Bearer hunter2xyz${bs}${dq}tailhunter2xyz" url`,
		],
		["bare dq escaped quote", `"Authorization: Bearer hunter2xyz${bs}${dq}tailhunter2xyz" url`],
		[
			"prefixed dq escaped quote",
			`x "Authorization: Bearer hunter2xyz${bs}${dq}tailhunter2xyz" url`,
		],
		["-H sq escaped quote", `curl -H 'Authorization: Bearer abc${bs}'tailhunter2xyz' url`],
		["-H sq shell-escaped quote", `curl -H 'Authorization: Bearer abc'${bs}''tailhunter2xyz' url`],
		["non-bearer glued tail", `curl -H "X-Api-Key: hunter2xyz${dq}tailhunter2xyz${dq} url`],
		["--header= form", "curl --header=Authorization:SECRETXYZ url"],
		["-H= form", "curl -H=Authorization:SECRETXYZ url"],
		["--header= bearer", `curl --header=Authorization:Bearer${bs} SECRETXYZ url`],
	];
	for (const [name, cmd] of leaky) {
		it(`scrubCommand hides ${name}`, () => {
			const out = scrubCommand(cmd, ctx());
			for (const x of secrets) expect(out).not.toContain(x);
		});
		it(`scrubArgs hides ${name}`, () => {
			const out = args([cmd]);
			for (const x of secrets) expect(out).not.toContain(x);
		});
	}

	it("scrubArgs hides a split -H value with an escaped quote", () => {
		const out = args(["-H", `Authorization: Bearer hunter2xyz${bs}${dq}tailhunter2xyz`, "url"]);
		expect(out).not.toContain("hunter2xyz");
	});

	it("keeps safe references and following arguments", () => {
		const a = `curl -H "Authorization: Bearer ${ref("API_TOKEN")}" -H "X-Api-Key: ${ref("A")}${ref("B")}" url`;
		expect(scrubCommand(a, ctx())).toBe(a);
		const out = scrubCommand("curl --header=Authorization:SECRETXYZ url", ctx());
		expect(out).toMatch(/^curl --header=Authorization:\$\{MCP_SRV_[A-Z_0-9]+\} url$/);
	});
});

describe("issue #456 round 4: escaped JSON in a command and quoted =-values", () => {
	const q = '\\"';
	const payload = (token: string): string =>
		`{${q}Authorization${q}:${q}Bearer ${token}${q},${q}model${q}:${q}x${q}}`;
	const cmdOf = (token: string): string => `echo ${payload(token)} | curl -d @-`;

	it("keeps an upper-case reference and the later keys in escaped JSON", () => {
		const cmd = cmdOf(ref("TOKEN"));
		expect(scrubCommand(cmd, ctx())).toBe(cmd);
	});

	it("scrubArgs keeps an upper-case reference in escaped JSON", () => {
		expect(scrubArgs([cmdOf(ref("TOKEN"))], ctx()).args[0]).toBe(cmdOf(ref("TOKEN")));
	});

	it("hides a secret token in escaped JSON and keeps the model key", () => {
		for (const token of ["hunter2xyz", ref("tok")]) {
			for (const out of [
				scrubCommand(cmdOf(token), ctx()),
				scrubArgs([cmdOf(token)], ctx()).args[0] ?? "",
			]) {
				expect(out).not.toContain("hunter2xyz");
				expect(out).not.toContain(ref("tok"));
				expect(out).toContain("model");
			}
		}
	});

	it("never leaks inside a -d payload (fail closed)", () => {
		for (const t of ["hunter2xyz", ref("tok")]) {
			const out = scrubCommand(`curl -d "${payload(t)}"`, ctx());
			expect(out).not.toContain("hunter2xyz");
			expect(out).not.toContain(ref("tok"));
		}
	});

	const eq: Array<[string, string]> = [
		["--header= dq", 'curl --header=X-Api-Key:"hunter2xyz" url'],
		["-H= sq", "curl -H=Authorization:'hunter2xyz' url"],
		["--header= dq with space", 'curl --header=Authorization:"Bearer hunter2xyz" url'],
	];
	for (const [name, cmd] of eq) {
		it(`hides a quoted =-value: ${name}`, () => {
			expect(scrubCommand(cmd, ctx())).not.toContain("hunter2xyz");
			expect(args([cmd])).not.toContain("hunter2xyz");
			expect(scrubCommand(cmd, ctx())).toMatch(/ url$/);
		});
	}
});

describe("issue #456 round 5: backslashes inside tokens and shell-word quote joins", () => {
	const q = '\\"';
	const leaks: Array<[string, string]> = [
		["basic with \\/ in JSON", `echo '{"Authorization":"Basic dXNl\\/cGFzcw=="}' | curl url`],
		[
			"basic with \\/ in escaped JSON",
			`echo {${q}Authorization${q}:${q}Basic dXNl\\/cGFzcw==${q}} | curl`,
		],
		["bare bearer with backslash", "echo Bearer hunter2xyz\\tail1234 | curl"],
		["bare basic with backslash", "echo Basic YWJj\\hunter2xyz | curl"],
		["bearer x\\y", "curl -d x Bearer hunter2xyz\\tail1234"],
	];
	for (const [name, cmd] of leaks) {
		it(`hides ${name}`, () => {
			for (const out of [scrubCommand(cmd, ctx()), args([cmd])]) {
				for (const x of ["cGFzcw==", "tail1234", "hunter2xyz", "YWJj"])
					expect(out).not.toContain(x);
			}
		});
	}

	it("keeps the escaped-JSON upper-case reference unchanged", () => {
		const cmd = `echo {${q}Authorization${q}:${q}Bearer ${ref("TOKEN")}${q},${q}model${q}:${q}x${q}} | curl`;
		expect(scrubCommand(cmd, ctx())).toBe(cmd);
	});

	it("keeps the rest of the command after a quote-joined header value", () => {
		const a = `curl -H 'Authorization: Bearer '"$TOKEN" https://api.x/y -d 'k'`;
		const b = 'curl -H "Authorization: Bearer "$TOKEN url';
		for (const [cmd, keep] of [
			[a, ["https://api.x/y", "-d 'k'"]],
			[b, [" url"]],
		] as const) {
			for (const out of [scrubCommand(cmd, ctx()), args([cmd])]) {
				for (const k of keep) expect(out).toContain(k);
			}
		}
		const out = scrubCommand(a, ctx());
		expect(out.split("'").length % 2).toBe(1);
	});

	it("still hides quote-glued tails", () => {
		for (const cmd of [
			`curl -H "X-Api-Key: hunter2xyz"tailhunter2xyz" url`,
			`curl -H 'Authorization: Bearer abc'\\''tailhunter2xyz' url`,
		]) {
			const out = scrubCommand(cmd, ctx());
			expect(out).not.toContain("hunter2xyz");
			expect(out).toMatch(/ url$/);
		}
	});
});
