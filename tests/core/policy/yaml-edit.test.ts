import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { appendItems, setHookStatus, YamlEditError } from "../../../src/core/policy/yaml-edit.js";

const HOOKS = `# operator header
hooks:
  # keep me
  - id: a
    event: post_tool
    command: /opt/a.sh
    status: pending # trailing on a
  - id: b # about b
    event: post_tool
    command: /opt/b.sh
    status: pending
`;

describe("setHookStatus", () => {
	it("flips only the matching hook and keeps every comment", () => {
		const out = setHookStatus(HOOKS, "a", "active");
		expect(out).not.toBeNull();
		expect(out).toContain("# operator header");
		expect(out).toContain("# keep me");
		expect(out).toContain("# about b");
		expect(out).toContain("# trailing on a");
		const hooks = (parse(out ?? "") as { hooks: { id: string; status: string }[] }).hooks;
		expect(hooks.map((h) => [h.id, h.status])).toEqual([
			["a", "active"],
			["b", "pending"],
		]);
	});

	it("returns null for an unknown id, a missing hooks key, or a non-sequence", () => {
		expect(setHookStatus(HOOKS, "zzz", "active")).toBeNull();
		expect(setHookStatus("# nothing\n", "a", "active")).toBeNull();
		expect(() => setHookStatus("hooks: nope\n", "a", "active")).toThrow(YamlEditError);
	});

	it("throws YamlEditError on unparseable text", () => {
		expect(() => setHookStatus("hooks: [unclosed\n", "a", "active")).toThrow(YamlEditError);
	});
});

describe("appendItems", () => {
	it("appends to an existing sequence keeping comments and prior items verbatim", () => {
		const out = appendItems(HOOKS, "hooks", [{ id: "c", event: "post_tool", command: "/c" }]);
		expect(out.startsWith(HOOKS.trimEnd())).toBe(true);
		expect(out).toContain("# operator header");
		expect(out).toContain("# about b");
		const hooks = (parse(out) as { hooks: { id: string }[] }).hooks;
		expect(hooks.map((h) => h.id)).toEqual(["a", "b", "c"]);
	});

	it("creates the document without comments when text is null, using the seed", () => {
		const out = appendItems(null, "allow", ["Bash(ls:*)"], {
			posture: "no-prompts",
			denyFloor: [],
		});
		expect(parse(out)).toEqual({ posture: "no-prompts", denyFloor: [], allow: ["Bash(ls:*)"] });
		expect(out).not.toContain("#");
	});

	it("creates a missing or empty key and keeps the other keys and comments", () => {
		const out = appendItems("# top\nposture: no-prompts\nallow:\n", "allow", ["x"]);
		expect(out).toContain("# top");
		expect(parse(out)).toEqual({ posture: "no-prompts", allow: ["x"] });
		expect(parse(appendItems("# only a comment\n", "servers", [{ id: "s" }]))).toEqual({
			servers: [{ id: "s" }],
		});
	});

	it("returns the text unchanged for no items, and throws on unparseable text", () => {
		expect(appendItems(HOOKS, "hooks", [])).toBe(HOOKS);
		expect(() => appendItems("a: [unclosed\n", "a", [1])).toThrow(YamlEditError);
	});
});

describe("edge cases from review", () => {
	it("accept-hook targets the pending hook when an active hook shares the id", () => {
		const text = "hooks:\n  - id: a\n    status: active\n  - id: a\n    status: pending\n";
		const out = setHookStatus(text, "a", "active");
		expect(
			(parse(out ?? "") as { hooks: { status: string }[] }).hooks.map((h) => h.status),
		).toEqual(["active", "active"]);
		expect(setHookStatus("hooks:\n  - id: a\n    status: active\n", "a", "active")).toBeNull();
	});

	it("refuses to overwrite an aliased key instead of dropping its content", () => {
		const text = "x: &h\n  - id: a\nhooks: *h\n";
		expect(() => appendItems(text, "hooks", [{ id: "n" }])).toThrow(YamlEditError);
		expect(() => setHookStatus(text, "a", "active")).toThrow(YamlEditError);
	});

	it("keeps comments on an empty key", () => {
		const out = appendItems("# top\nhooks: # why\n", "hooks", [{ id: "c" }]);
		expect(out).toContain("# top");
		expect(out).toContain("# why");
		expect(parse(out)).toEqual({ hooks: [{ id: "c" }] });
	});

	it("keeps CRLF line endings", () => {
		const out = appendItems("# c\r\nhooks:\r\n  - id: a\r\n", "hooks", [{ id: "b" }]);
		expect(out.replaceAll("\r\n", "")).not.toContain("\n");
		expect(out).toContain("# c");
	});

	it("appends block-style items to an empty flow sequence", () => {
		const out = appendItems("hooks: []\n", "hooks", [{ id: "c" }]);
		expect(out).toBe("hooks:\n  - id: c\n");
	});
});
