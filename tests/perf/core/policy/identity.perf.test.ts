import { describe, it } from "vitest";
import { identify } from "../../../../src/core/policy/identity.js";
import { expectLinear } from "../../helpers/linear-time.js";

describe("issue #452: marker and heading scans run in linear time", () => {
	const shapes: Array<[string, (n: number) => string]> = [
		["BEGIN marker with trailing spaces", (n) => `<!-- BEGIN a${" ".repeat(n)}x`],
		["BEGIN marker of spaces", (n) => `<!-- BEGIN ${" ".repeat(n)}x`],
		["heading with trailing spaces", (n) => `# a${" ".repeat(n)}x`],
		["heading of spaces", (n) => `# ${" ".repeat(n)}x`],
		["heading with hash runs", (n) => `# ${" #".repeat(n / 2)}x`],
	];
	for (const [name, block] of shapes) {
		it(`identifies a ${name} in linear time`, () => {
			expectLinear((n) => identify(block(n)), { n: 12_500 });
		});
	}
});
