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
