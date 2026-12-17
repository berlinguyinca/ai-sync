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

	it("brace floods stay fast (the opener rescan was quadratic)", () => {
		for (const unit of ["{", "{a,"]) {
			const start = performance.now();
			expect(matchDenyFloor(`rm -rf ${unit.repeat(20_000)}`, FLOOR)).not.toBeNull();
			expect(performance.now() - start).toBeLessThan(1_500);
		}
	});

	it("heredoc floods stay fast (each opener rescanned the rest)", () => {
		const start = performance.now();
		expect(matchDenyFloor("cat <<E\n".repeat(25_000), FLOOR)).not.toBeNull();
		expect(performance.now() - start).toBeLessThan(1_500);
	});

	it("refuses an over-limit command quickly instead of parsing it", () => {
		const start = performance.now();
		expect(matchDenyFloor(`echo ${"'a' ".repeat(500_000)}`, FLOOR)).not.toBeNull();
		expect(performance.now() - start).toBeLessThan(1_500);
	});

	it("parses a command at the limits within budget", () => {
		const start = performance.now();
		expect(matchDenyFloor("echo a; ".repeat(25_000), FLOOR)).toBeNull();
		expect(performance.now() - start).toBeLessThan(3_000);
	});
});
