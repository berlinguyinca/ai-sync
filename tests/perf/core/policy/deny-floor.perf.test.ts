import { describe, expect, it } from "vitest";
import { matchDenyFloor } from "../../../../src/core/policy/permissions.js";
import { FloorRuleKind } from "../../../../src/core/policy/schema.js";
import { expectLinear } from "../../helpers/linear-time.js";

const FLOOR = FloorRuleKind.options.map((kind) => ({
	id: kind,
	kind,
	pattern: kind,
	provenance: { source: "builtin" as const, addedAt: "2026-01-01T00:00:00Z" },
}));

describe("issue #503: deny-floor matching scales linearly with command length", () => {
	it("matches a very long benign command in linear time", () => {
		expectLinear((n) => matchDenyFloor(`echo ${"word ".repeat(n)}`, FLOOR), { n: 5_000 });
	});

	it("still blocks a floor command after 20k words", () => {
		const hit = matchDenyFloor(`echo ${"word ".repeat(20_000)}; rm -rf /`, FLOOR);
		expect(hit).not.toBeNull();
	});
});
