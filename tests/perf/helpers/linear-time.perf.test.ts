import { describe, expect, it } from "vitest";
import { expectLinear, expectLinearAsync } from "./linear-time.js";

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

	it("fails a quadratic function on the default path", () => {
		expect(() => expectLinear(quadratic)).toThrow(/superlinear/);
	});

	it("fails growth that only appears above a run still under the floor", () => {
		const cliff = (n: number): number => {
			let x = 0;
			if (n > 20_000) for (let i = 0; i < 2e8; i++) x += i & 1;
			return x;
		};
		expect(() => expectLinear(cliff, { n: 5_000, rounds: 1, reps: 1 })).toThrow(/superlinear/);
	});

	it("fails when the backstop ceiling is exceeded", () => {
		expect(() => expectLinear(linear, { n: 1_000, ceilingMs: 0 })).toThrow(/ceiling/);
	});
});

describe("expectLinearAsync", () => {
	it("passes a linear async function", async () => {
		await expectLinearAsync(async (n) => linear(n), { n: 1_000 });
	});

	it("fails a quadratic async function", async () => {
		await expect(expectLinearAsync(async (n) => quadratic(n))).rejects.toThrow(/superlinear/);
	});
});
