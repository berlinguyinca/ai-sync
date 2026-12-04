import { describe, it } from "vitest";
import { slugify } from "../../../../src/core/policy/slug.js";
import { expectLinear } from "../../helpers/linear-time.js";

describe("slugify performance", () => {
	// issue #452: `-+$` is quadratic on a long dash run that is not at the end.
	const shapes: Array<[string, (n: number) => string]> = [
		["dash run then letter", (n) => `a${"-".repeat(n)}x`],
		["dash run then bang", (n) => `a${"-".repeat(n)}!`],
		["alternating", (n) => "a-".repeat(n / 2)],
	];
	for (const [name, text] of shapes) {
		it(`slugifies ${name} in linear time`, () => {
			expectLinear((n) => slugify(text(n)), { n: 12_500 });
		});
	}
});
