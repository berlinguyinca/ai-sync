import { describe, expect, it } from "vitest";
import { slugify } from "../../../src/core/policy/slug.js";

describe("slugify", () => {
	it("keeps id-safe characters and trims edges", () => {
		expect(slugify("--My Server!--")).toBe("my-server");
		expect(slugify("a.b_c-d")).toBe("a.b_c-d");
		expect(slugify("___")).toBe("");
	});

	// issue #452: `-+$` is quadratic on a long dash run that is not at the end.
	const shapes: Array<[string, string]> = [
		["dash run then letter", `a${"-".repeat(100_000)}x`],
		["dash run then bang", `a${"-".repeat(100_000)}!`],
		["alternating", "a-".repeat(50_000)],
	];
	for (const [name, text] of shapes) {
		it(`slugifies ${name} in under 1s`, () => {
			const t0 = performance.now();
			slugify(text);
			expect(performance.now() - t0).toBeLessThan(1000);
		});
	}
});
