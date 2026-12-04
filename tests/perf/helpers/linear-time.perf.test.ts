import { describe, expect, it } from "vitest";
import { expectLinear } from "./linear-time.js";

/** Real O(n^2): each of n lookups scans an n-element array. */
function quadratic(n: number): number {
	const items = Array.from({ length: n }, (_, i) => i);
	let hits = 0;
	for (let i = 0; i < n; i++) if (items.indexOf(n - 1 - i) >= 0) hits++;
	return hits;
}

function linear(n: number): number {
	let hits = 0;
	for (let i = 0; i < n * 50; i++) hits += i & 1;
	return hits;
}

describe("expectLinear", () => {
	it("passes a linear function", () => {
		expect(() => expectLinear(linear, { n: 1_000 })).not.toThrow();
	});

	it("fails a quadratic function", () => {
		expect(() => expectLinear(quadratic, { n: 8_000, maxN: 8_000, floorMs: 1 })).toThrow(
			/superlinear/,
		);
	});

	it("fails when the backstop ceiling is exceeded", () => {
		expect(() => expectLinear(linear, { n: 1_000, ceilingMs: 0 })).toThrow(/ceiling/);
	});
});
