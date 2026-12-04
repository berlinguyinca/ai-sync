import { describe, it } from "vitest";
import { extractScripts } from "../../../../src/core/verify/claude.js";
import { expectLinear } from "../../helpers/linear-time.js";

describe("issue #452: extractScripts runs in linear time", () => {
	const shapes: Array<[string, (n: number) => string]> = [
		["comma run", (n) => `/home/u/x${",".repeat(n)}!`],
		["comma-colon-backslash run", (n) => `/home/u/x${",:\\".repeat(n / 3)}!`],
		["unclosed config-dir default", (n) => "${CLAUDE_CONFIG_DIR:-".repeat(n / 20)],
	];
	for (const [name, command] of shapes) {
		it(`handles a ${name} in linear time`, () => {
			expectLinear((n) => extractScripts(command(n), "/home/u", "/home/u/.claude"), {
				n: 12_500,
			});
		});
	}
});

describe("issue #455: extractScripts many-matches shapes stay linear", () => {
	for (const [name, sep] of [
		["space-separated", " "],
		["semicolon-separated", ";"],
	] as const) {
		it(`handles many ${name} matches in linear time`, () => {
			expectLinear(
				(n) => extractScripts(`${sep}/home/u/a`.repeat(n), "/home/u", "/home/u/.claude"),
				{ n: 6_250, maxRatio: 12 },
			);
		});
	}
});
