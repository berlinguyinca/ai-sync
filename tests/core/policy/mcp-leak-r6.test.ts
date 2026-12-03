import { describe, expect, it } from "vitest";
import { type SecretCtx, scrubArgs, scrubCommand } from "../../../src/core/policy/mcp-scrub.js";

const ctx = (): SecretCtx => ({ id: "srv", source: "s", secrets: [], placeholders: [] });
const scrub = (args: string[]): string => JSON.stringify(scrubArgs(args, ctx()).args);

describe("round-6 scrub leaks", () => {
	const cases: Array<[string, string[], string]> = [
		["escaped quotes flag", [`x -c "tool --password \\"hunter2x\\""`], "hunter2x"],
		["escaped quotes export", [`bash -c "export API_KEY=\\"hunter2x\\"; run"`], "hunter2x"],
		["escaped quotes eq flag", [`sh -c "tool --token=\\"hunter2x\\""`], "hunter2x"],
		["posix quote idiom", [`sh -c 'echo '\\''--api-key hunter2x'\\'''`], "hunter2x"],
		["quote-led flag", [`"--token hunter2x"`], "hunter2x"],
		["single-quote-led flag", ["'--api-key hunter2x'"], "hunter2x"],
		["flag in eq quote", [`--opts="--token hunter2x"`], "hunter2x"],
		["quoted arg after args", ["node", "s.js", `"--password hunter2x"`], "hunter2x"],
		["semicolon flag", ["a;--token hunter2x"], "hunter2x"],
		["Authorization Token", ["curl -H 'Authorization: Token hunter2x'"], "hunter2x"],
		["Authorization NTLM", ["Authorization: NTLM hunter2x"], "hunter2x"],
		[
			"Authorization Digest",
			[`Authorization: Digest username="u", response="hunter2x"`],
			"hunter2x",
		],
		["Cookie multi", ["Cookie: a=b; sid=hunter2x"], "hunter2x"],
		["json after flag", [`sh -c "tool --config '{\\"apiKey\\":\\"hunter2x\\"}'"`], "hunter2x"],
		["json assign in shell", [`tool --config={"apiKey":"hunter2x"}`], "hunter2x"],
		["json in sh -c", ["sh", "-c", `tool --config '{"apiKey":"hunter2x"}'`], "hunter2x"],
		["json single quoted", [`--cfg '{"token":"hunter2x"}'`], "hunter2x"],
		[
			"doubly escaped json",
			[`sh -c "tool --config '{\\\\\\"apiKey\\\\\\":\\\\\\"hunter2x\\\\\\"}'"`],
			"hunter2x",
		],
	];
	for (const [name, args, secret] of cases) {
		it(`scrubs ${name}`, () => {
			expect(scrub(args)).not.toContain(secret);
		});
	}

	it("scrubs a quote-led flag in a command string", () => {
		expect(scrubCommand(`node s.js "--api-key hunter2x"`, ctx())).not.toContain("hunter2x");
	});

	it("keeps benign args", () => {
		expect(scrub(["--port", "8080"])).toContain("8080");
		expect(scrub(["tool --port 80"])).toContain("tool --port 80");
		expect(scrub(["@a/b@1"])).toContain("@a/b@1");
		expect(scrub(["Accept: application/json"])).toContain("Accept: application/json");
		expect(scrub([`sh -c "tool --port \\"80\\""`])).toContain("--port");
	});

	it("handles non-secret JSON config without crashing", () => {
		const out = scrub(["--config", `{"port":80}`, `x --config '{"port":80}'`]);
		expect(out).toContain("80");
	});

	it("scrubs thousands of distinct tokens quickly with stable suffixes", () => {
		const args: string[] = [];
		for (let i = 0; i < 4000; i++) args.push("--token", `v${i}`);
		const c = ctx();
		const start = Date.now();
		const out = scrubArgs(args, c).args;
		expect(Date.now() - start).toBeLessThan(2000);
		expect(out[1]).toBe(["$", "{MCP_SRV_TOKEN}"].join(""));
		expect(out[3]).toBe(["$", "{MCP_SRV_TOKEN_2}"].join(""));
		expect(out[5]).toBe(["$", "{MCP_SRV_TOKEN_3}"].join(""));
		expect(new Set(c.placeholders).size).toBe(4000);
	});
});
