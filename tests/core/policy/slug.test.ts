import { describe, expect, it } from "vitest";
import { slugify } from "../../../src/core/policy/slug.js";

describe("slugify", () => {
	it("keeps id-safe characters and trims edges", () => {
		expect(slugify("--My Server!--")).toBe("my-server");
		expect(slugify("a.b_c-d")).toBe("a.b_c-d");
		expect(slugify("___")).toBe("");
	});
});
