import { describe, expect, it } from "vitest";
import { type DaemonSummary, daemonHealthy } from "../../../src/core/daemon/summary.js";

const base: DaemonSummary = {
	platform: "linux",
	supported: true,
	installed: true,
	lastTickAt: "2026-12-16T10:00:00.000Z",
	lastResult: "idle",
	conflict: null,
	held: [],
	warnings: [],
};

describe("daemonHealthy", () => {
	it("is healthy when installed with a clean last tick", () => {
		expect(daemonHealthy(base)).toBe(true);
		expect(daemonHealthy({ ...base, lastResult: null, lastTickAt: null })).toBe(true);
	});

	it("is unhealthy when supported but not installed", () => {
		expect(daemonHealthy({ ...base, installed: false })).toBe(false);
	});

	it("is unhealthy when the scheduler state is unknown", () => {
		expect(daemonHealthy({ ...base, installed: null })).toBe(false);
	});

	it.each(["error", "conflict", "blocked"] as const)("is unhealthy after a %s tick", (r) => {
		expect(daemonHealthy({ ...base, lastResult: r })).toBe(false);
	});

	it("is unhealthy with a recorded conflict", () => {
		expect(daemonHealthy({ ...base, conflict: { files: ["policy/a.md"] } })).toBe(false);
	});

	it("treats an unsupported platform as healthy", () => {
		expect(daemonHealthy({ ...base, supported: false, installed: false })).toBe(true);
	});
});
