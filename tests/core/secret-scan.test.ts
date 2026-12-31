import { describe, expect, it } from "vitest";
import { scanForSecrets } from "../../src/core/secret-scan.js";

// Built from fragments so no literal credential-shaped string sits in the repo.
const ghToken = ["gh", "p_", "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"].join("");
const slackToken = ["xo", "xb-", "123456789012-1234567890123-", "AbCdEfGhIjKlMnOpQrStUvWx"].join(
	"",
);

describe("scanForSecrets", () => {
	it("detects planted tokens and reports path/line/ruleId only", async () => {
		const result = await scanForSecrets([
			{ path: "a/one.json", content: `{\n"token": "${ghToken}"\n}\n` },
			{ path: "b/two.md", content: `ok\nok\nSLACK=${slackToken}\n` },
			{ path: "c/clean.md", content: "nothing here\n" },
		]);
		expect(result.findings).toHaveLength(2);
		const gh = result.findings.find((f) => f.path === "a/one.json");
		expect(gh?.line).toBe(2);
		expect(gh?.ruleId).toMatch(/github/i);
		expect(result.findings.find((f) => f.path === "b/two.md")?.line).toBe(3);
		for (const f of result.findings)
			expect(Object.keys(f).sort()).toEqual(["line", "path", "ruleId"]);
		const out = JSON.stringify(result);
		expect(out).not.toContain(ghToken);
		expect(out).not.toContain(slackToken);
	});

	it("ignores documentation placeholders but not real Slack webhooks", async () => {
		const base = ["https://hooks.slack", ".com/services/"].join("");
		const real = `${base}T0A1B2C3D/B0A1B2C3D/aB3dE5fG7hJ9kL1mN3pQ5rS7`;
		const result = await scanForSecrets([
			{ path: "doc.md", content: `URL: ${base}T00/B00/xxx...\nX="${base}T00/B00/xxx"\n` },
			{ path: "real.md", content: `${real}\n` },
			{ path: "partly.md", content: `${base}T00/B00/xxxaB3dE5fG7hJ9kL1mN3pQ5\n` },
		]);
		expect(result.findings.map((f) => f.path).sort()).toEqual(["partly.md", "real.md"]);
	});

	it("skips binary and oversized files", async () => {
		const big = `${"x".repeat(1024 * 1024 + 1)}\n${ghToken}`;
		const result = await scanForSecrets([
			{ path: "bin.dat", content: `\u0000\u0001${ghToken}` },
			{ path: "big.txt", content: big },
		]);
		expect(result.findings).toEqual([]);
		expect(result.skipped.sort()).toEqual(["big.txt", "bin.dat"]);
	});

	it("honors the inline allow marker for the matching ruleId only", async () => {
		const first = await scanForSecrets([{ path: "x.md", content: `T=${ghToken}\n` }]);
		const ruleId = first.findings[0]?.ruleId ?? "";
		expect(ruleId).not.toBe("");
		const allowed = await scanForSecrets([
			{ path: "x.md", content: `T=${ghToken} # ai-sync:allow-secret ${ruleId}\n` },
		]);
		expect(allowed.findings).toEqual([]);
		const other = await scanForSecrets([
			{ path: "x.md", content: `T=${ghToken} # ai-sync:allow-secret some.other-rule\n` },
		]);
		expect(other.findings).toHaveLength(1);
	});

	it("applies the marker only to the token's own line (lone CR, U+2028, id prefix)", async () => {
		const marker = "# ai-sync:allow-secret";
		const first = await scanForSecrets([{ path: "x.md", content: `T=${ghToken}\n` }]);
		const id = first.findings[0]?.ruleId ?? "";
		for (const br of ["\r", "\u2028"]) {
			const r = await scanForSecrets([
				{ path: "y.md", content: `a${br}b${br}T=${ghToken}\nx\n${marker} ${id}\n` },
			]);
			expect(r.findings).toHaveLength(1);
		}
		const prefixed = await scanForSecrets([
			{ path: "z.md", content: `T=${ghToken} ${marker} ${id}-x\n` },
		]);
		expect(prefixed.findings).toHaveLength(1);
	});
});
