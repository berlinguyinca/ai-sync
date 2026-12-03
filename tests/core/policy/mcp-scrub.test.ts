import { describe, expect, it } from "vitest";
import {
	neutral,
	refName,
	refsIn,
	type SecretCtx,
	scrubArgs,
	scrubCommand,
	scrubUrl,
} from "../../../src/core/policy/mcp-scrub.js";

const ctx = (): SecretCtx => ({ id: "srv", source: "s", secrets: [], placeholders: [] });
const ref = (n: string): string => ["$", "{", n, "}"].join("");
const PW = "plainsecretvalue";

describe("mcp-scrub", () => {
	it("recognises references", () => {
		expect(refName(ref("A_B"))).toBe("A_B");
		expect(refName("$A")).toBe("A");
		expect(refName("{env:A}")).toBe("A");
		expect(refName("x")).toBeNull();
		expect(refName(3)).toBeNull();
		expect(refsIn(`a ${ref("X")} {env:Y}`)).toEqual(["X", "Y"]);
	});

	it("scrubUrl handles userinfo, fragment, query, path and invalid input", () => {
		const c = ctx();
		expect(scrubUrl("not a url", c)).toBeNull();
		expect(scrubUrl("https://h.example/a?x=1", c)).toBe("https://h.example/a");
		expect(scrubUrl(`https://h.example/a?k=${ref("K")}`, c)).toBe(
			`https://h.example/a?k=${ref("K")}`,
		);
		expect(scrubUrl(`redis://:${PW}@h:6379/0#f`, c)).not.toContain(PW);
		expect(scrubUrl("https://h.example/%E0%A4%A/ok", c)).toBe("https://h.example/%E0%A4%A/ok");
		expect(scrubUrl("https://h.example/sk-abcdefghijkl/x", c)).not.toContain("sk-abcdefghijkl");
		expect(c.secrets.length).toBeGreaterThan(0);
	});

	it("scrubs json args, bad json, and quoted/inline forms", () => {
		const out = (args: string[]) => JSON.stringify(scrubArgs(args, ctx()).args);
		expect(out([`{"token":"${PW}","n":[1,${ref("R")},null,""],"o":{"x":"y"}}`])).not.toContain(PW);
		expect(out([`{"token":${PW}`])).not.toContain(PW);
		expect(out([`--cfg={"password":"${PW}"}`])).not.toContain(PW);
		expect(
			out(["sh", "-c", `export TOKEN='${PW}'; x --password "${PW}" Cookie:${PW}`]),
		).not.toContain(PW);
		expect(out(["-H", `Authorization: Bearer ${PW}`, `-HX-Key: ${PW}`])).not.toContain(PW);
		expect(out([`--header=X: ${ref("V")}`, "--header", "garbage"])).not.toContain("garbage");
		expect(out([`--password`, ref("P"), "--auth", PW])).not.toContain(PW);
		expect(out([`--${"a".repeat(30)}1=x`])).not.toContain("a".repeat(30));
	});

	it("scrubCommand and neutral", () => {
		const c = ctx();
		const s = scrubCommand(`run --token=${PW} -e`, c);
		expect(s).not.toContain(PW);
		expect(neutral(s, c)).toContain("MCP_TOKEN");
		expect(scrubCommand("", c)).toBe("");
	});
});
