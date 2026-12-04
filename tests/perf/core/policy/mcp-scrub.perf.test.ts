import { describe, it } from "vitest";
import { type SecretCtx, scrubArgs, scrubCommand } from "../../../../src/core/policy/mcp-scrub.js";
import { expectLinear } from "../../helpers/linear-time.js";

const ctx = (): SecretCtx => ({ id: "srv", source: "s", secrets: [], placeholders: [] });
const args = (a: string[]): string => JSON.stringify(scrubArgs(a, ctx()).args);
const cmd = (c: string): string => scrubCommand(c, ctx());
const ref = (n: string): string => ["$", "{", n, "}"].join("");

describe("issue #446: linear time on backslash runs", () => {
	const run = (n: number): string => "\\".repeat(n);
	const shapes: Array<[string, (n: number) => string]> = [
		["bare run", (n) => run(n)],
		["run then quote", (n) => `${run(n)}"`],
		["run then json key", (n) => `${run(n)}"apiKey${run(n)}":`],
		["quote then run", (n) => `"${run(n)}`],
		["assign then run", (n) => `--x=${run(n)}"`],
		["escaped quote run", (n) => `x ${run(n)}"a${run(n)}"`],
		["flag then run", (n) => `--token ${run(n)}`],
	];
	for (const [name, text] of shapes) {
		it(`scrubs ${name} in linear time`, () => {
			expectLinear(
				(n) => {
					const t = text(n);
					return [args([t]), cmd(t)];
				},
				{ n: 12_500 },
			);
		});
	}
});

describe("issue #446 review round 2: linear time on long runs", () => {
	const B = (n: number): string => "\\".repeat(n);
	/** `unit` repeated to ~n characters. */
	const rep = (unit: string) => (n: number) => unit.repeat(Math.ceil(n / unit.length));
	const timed: Array<[string, (n: number) => string]> = [
		["sensitive value, backslash run", (n) => `x {"password":${B(n)}"abc"}`],
		["sensitive value, runs both sides", (n) => `{"password":${B(n)}"${B(n)}"}`],
		["sensitive value, unclosed", (n) => `{"password":${B(n)}"hunter22xx"`],
		["long alphanumeric run", rep("b")],
		["long scheme-like run", (n) => `${"a".repeat(n)}:/`],
		["long digit run", rep("1")],
		["long dash run", rep("-")],
		["long dash-word run", rep("--a")],
		["long space run", rep(" ")],
		["long quote run", rep('"')],
		["long apostrophe run", rep("'")],
		["long colon run", rep(":")],
		["long slash run", rep("/a")],
		["long equals run", rep("a=")],
		["long brace run", rep("{")],
		["long bracket run", (n) => '{"auth":'.concat("[".repeat(n))],
		["repeated key run", rep('"auth":')],
		["header-like run", rep("a:")],
		["bearer run", (n) => `Bearer${" ".repeat(n)}`],
		["unclosed dq assigns", rep('a="')],
		["escaped quote pairs", rep('a=\\"b ')],
		["unclosed sq flags", rep("--a '")],
		["dollar run", rep("$")],
		["percent run", rep("%a")],
	];
	for (const [name, text] of timed) {
		it(`scrubs ${name} in linear time`, () => {
			expectLinear(
				(n) => {
					const t = text(n);
					return [cmd(t), args([t]), args(["--x", t])];
				},
				{ n: 12_500 },
			);
		});
	}
});

describe("issue #446 rounds 4 and 5: linear time on reference-name input", () => {
	it("stays linear on adversarial equals-form input", () => {
		expectLinear(
			(n) => {
				const big = `--token=$${"A".repeat(n)}`;
				return [args([big]), cmd(`tool ${big} token=$${"a".repeat(n)}`)];
			},
			{ n: 12_500 },
		);
	});

	it("stays linear on adversarial header and json input", () => {
		expectLinear(
			(n) => [
				cmd(`curl -H "X-Api-Key: $${"A".repeat(n)}`),
				args(["-H", `Authorization: Bearer $${"a".repeat(n)}`]),
				cmd(`{"password":$${"a".repeat(n)}`),
			],
			{ n: 12_500 },
		);
	});
});

describe("issue #456: stays linear on composite header input", () => {
	it("scrubs long composite header references in linear time", () => {
		expectLinear(
			(n) => [
				args(["-H", `Authorization: Bearer ${ref("A").repeat(n / 10)}`]),
				args(["-H", `X-Api-Key: ${ref("a").repeat(n / 10)}`]),
				args([`curl -H "X-Api-Key: ${ref("A").repeat(n / 10)}${ref("a")}"`]),
			],
			{ n: 12_500 },
		);
	});
});

describe("issue #456 round 3: stays linear on escaped-quote and =-joined header input", () => {
	const shapes: Array<[string, (n: number) => string]> = [
		[
			"escaped quote run in a bearer value",
			(n) => `curl -H "Authorization: Bearer ${'\\"'.repeat(n / 2)}" url`,
		],
		[
			"unclosed bearer with escaped quotes",
			(n) => `x "Authorization: Bearer a${'\\"b'.repeat(n / 3)}`,
		],
		["repeated --header=Authorization:", (n) => "--header=Authorization:".repeat(n / 22)],
		["repeated -H=Authorization: with values", (n) => "-H=Authorization:x ".repeat(n / 19)],
		[
			"long escaped-JSON payload with Bearer",
			(n) =>
				`echo ${'{\\"Authorization\\":\\"Bearer a\\",\\"k\\":\\"v\\"},'.repeat(n / 40)} | curl`,
		],
		["quoted =-value runs", (n) => `--header=X-Api-Key:${'"a b"'.repeat(n / 5)} url`],
		["bearer with \\/ runs", (n) => `echo Bearer a${"\\/".repeat(n / 2)} | curl`],
		["bearer with \\\\ runs", (n) => `echo Basic a${"\\".repeat(n)} | curl`],
		["bearer with \\\\ runs then quote", (n) => `echo Basic a${"\\".repeat(n)}" | curl`],
		[
			"many quote-joined headers",
			(n) => `curl ${`-H 'Authorization: Bearer '"$T" `.repeat(n / 30)}url`,
		],
		["glued quote tails", (n) => `-H "X-Api-Key: ${ref("A")}${'"a'.repeat(n / 2)}" url`],
		[
			"shell-escaped single quote tails",
			(n) => `-H 'Authorization: Bearer a${"'\\''b".repeat(n / 5)}' url`,
		],
	];
	for (const [name, text] of shapes) {
		it(`scrubs ${name} in linear time`, () => {
			expectLinear(
				(n) => {
					const t = text(n);
					return [args([t]), cmd(t)];
				},
				{ n: 12_500 },
			);
		});
	}
});

describe("round-6: many distinct tokens", () => {
	it("scrubs thousands of distinct tokens in linear time", () => {
		expectLinear(
			(count) => {
				const a: string[] = [];
				for (let i = 0; i < count; i++) a.push("--token", `v${i}`);
				return scrubArgs(a, ctx());
			},
			{ n: 1_000 },
		);
	});
});
