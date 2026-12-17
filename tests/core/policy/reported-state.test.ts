import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { shouldReport } from "../../../src/core/policy/reported-state.js";

let dir: string;
let file: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "reported-"));
	file = path.join(dir, "state", "policy-reported.json");
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("shouldReport", () => {
	const lines = [
		"Ingest rejected allow entry (overlaps the deny floor): Bash(rm -rf /)",
		"MCP ingest held: x",
	];

	it("is true for new lines, false for identical lines, true again after the set changes", async () => {
		expect(await shouldReport(file, lines)).toBe(true);
		expect(await shouldReport(file, lines)).toBe(false);
		expect(await shouldReport(file, [...lines, "more"])).toBe(true);
		expect(await shouldReport(file, [...lines, "more"])).toBe(false);
	});

	it("stores only a hash, mode 600, and leaves no temp file", async () => {
		await shouldReport(file, lines);
		const text = await fs.readFile(file, "utf8");
		expect(text).not.toContain("rm -rf");
		expect(text).not.toContain("MCP");
		expect(JSON.parse(text)).toEqual({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		expect(await fs.readdir(path.dirname(file))).toEqual(["policy-reported.json"]);
	});

	it("reports nothing for an empty first set, and again after a resolved set reappears", async () => {
		expect(await shouldReport(file, [])).toBe(false);
		await expect(fs.stat(file)).rejects.toThrow();
		expect(await shouldReport(file, lines)).toBe(true);
		expect(await shouldReport(file, [])).toBe(false);
		expect(await shouldReport(file, lines)).toBe(true);
	});

	it("treats a corrupt state file as never reported", async () => {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, "{not json");
		expect(await shouldReport(file, lines)).toBe(true);
	});
});
