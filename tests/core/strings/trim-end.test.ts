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

	it("is linear on a long non-trailing run", () => {
		const t0 = performance.now();
		trimEndChars(`${"/".repeat(100_000)}x`, "/");
		expect(performance.now() - t0).toBeLessThan(1000);
	});
});
