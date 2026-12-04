import { describe, expect, it } from "vitest";
import { trimEndChars } from "../../../src/core/strings/trim-end.js";

describe("trimEndChars", () => {
	it("trims only trailing characters from the set", () => {
		expect(trimEndChars("a//b///", "/")).toBe("a//b");
		expect(trimEndChars("x,:\\", "\\,:")).toBe("x");
		expect(trimEndChars("abc", "/")).toBe("abc");
		expect(trimEndChars("///", "/")).toBe("");
		expect(trimEndChars("", "/")).toBe("");
	});
});
