import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	handleDaemonInstall,
	handleDaemonStatus,
	handleDaemonTick,
	handleDaemonUninstall,
} from "../../src/cli/commands/daemon.js";
import { printDaemonSection } from "../../src/cli/commands/status.js";
import type { Io } from "../../src/core/daemon/summary.js";
import {
	daemonBackend,
	daemonSummary,
	formatDaemonSummary,
	readConflict,
} from "../../src/core/daemon/summary.js";
import type { Runner } from "../../src/core/daemon/systemd.js";

let tmp: string;
let stateDir: string;
let calls: string[];
let out: string[];
let err: string[];
let io: Io;

const runner: Runner = async (cmd, args) => {
	calls.push([cmd, ...args].join(" "));
	return { code: 0, stdout: "", stderr: "" };
};
const inactive: Runner = async () => ({ code: 3, stdout: "", stderr: "" });

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "daemon-cmd-"));
	stateDir = path.join(tmp, "state");
	await fs.mkdir(stateDir, { recursive: true });
	await fs.writeFile(path.join(tmp, "cli.js"), "");
	calls = [];
	out = [];
	err = [];
	io = { log: (l) => out.push(l), error: (l) => err.push(l) };
	process.exitCode = undefined;
});

afterEach(async () => {
	process.exitCode = undefined;
	await fs.rm(tmp, { recursive: true, force: true });
});

const fixture = async (): Promise<void> => {
	await fs.writeFile(
		path.join(stateDir, "daemon-state.json"),
		JSON.stringify({ lastTickAt: "2026-12-16T10:00:00.000Z", lastResult: "conflict" }),
	);
	await fs.writeFile(
		path.join(stateDir, "conflict.json"),
		JSON.stringify({
			recordedAt: "2026-12-16T10:00:00.000Z",
			stage: "ingest",
			files: ["policy/rules/10-a.md", "policy/mcp.yaml\u001b[31m"],
			reason: "SECRET-BODY-TEXT",
			content: "SECRET-BODY-TEXT",
		}),
	);
};

describe("daemon install/uninstall", () => {
	it("win32 prints unsupported and exits 0", async () => {
		await handleDaemonInstall({ io, platform: "win32" });
		expect(out.join("\n")).toContain("unsupported");
		expect(process.exitCode).toBe(0);
		await handleDaemonUninstall({ io, platform: "win32" });
		expect(process.exitCode).toBe(0);
		expect(daemonBackend({ platform: "win32" })).toBeNull();
	});

	it("linux writes the units and enables the timer through the runner", async () => {
		const configHome = path.join(tmp, "cfg");
		await handleDaemonInstall({
			io,
			platform: "linux",
			configHome,
			home: tmp,
			run: runner,
			interval: "120",
			node: "/usr/bin/node",
			cli: path.join(tmp, "cli.js"),
		});
		expect(process.exitCode).toBeUndefined();
		const timer = await fs.readFile(path.join(configHome, "systemd/user/ai-sync.timer"), "utf-8");
		expect(timer).toContain("OnUnitActiveSec=2min");
		expect(calls.some((c) => c.includes("enable --now ai-sync.timer"))).toBe(true);
		await handleDaemonUninstall({ io, platform: "linux", configHome, home: tmp, run: runner });
		await expect(fs.stat(path.join(configHome, "systemd/user/ai-sync.timer"))).rejects.toThrow();
	});

	it("rejects a bad interval with exit 1", async () => {
		await handleDaemonInstall({ io, platform: "linux", run: runner, home: tmp, interval: "abc" });
		expect(process.exitCode).toBe(1);
		expect(err.join("\n")).toContain("--interval");
		expect(calls).toEqual([]);
	});

	it.each(["5abc", "1.5", "0", "-3", ""])("rejects interval %j", async (interval) => {
		await handleDaemonInstall({ io, platform: "linux", run: runner, home: tmp, interval });
		expect(process.exitCode).toBe(1);
		expect(err.join("\n")).toContain("--interval");
		expect(calls).toEqual([]);
	});

	it("follows symlinks and warns about an npx cache path", async () => {
		const real = path.join(tmp, "_npx", "abc", "dist", "cli.js");
		await fs.mkdir(path.dirname(real), { recursive: true });
		await fs.writeFile(real, "");
		const link = path.join(tmp, "link.js");
		await fs.symlink(real, link);
		const configHome = path.join(tmp, "cfg2");
		await handleDaemonInstall({
			io,
			platform: "linux",
			configHome,
			home: tmp,
			run: runner,
			node: "/usr/bin/node",
			cli: link,
		});
		expect(out.join("\n")).toContain("ephemeral npx cache path");
		const service = await fs.readFile(
			path.join(configHome, "systemd/user/ai-sync.service"),
			"utf-8",
		);
		expect(service).toContain(await fs.realpath(real));
	});

	it("reports a failing scheduler with exit 1", async () => {
		const failing: Runner = async () => ({ code: 1, stdout: "", stderr: "boom" });
		await handleDaemonInstall({
			io,
			platform: "linux",
			configHome: path.join(tmp, "c"),
			home: tmp,
			run: failing,
			node: "/usr/bin/node",
			cli: path.join(tmp, "cli.js"),
		});
		expect(process.exitCode).toBe(1);
		await handleDaemonUninstall({ io, platform: "linux", run: failing, home: tmp });
		expect(process.exitCode).toBe(1);
	});
});

describe("daemon status", () => {
	it("--json carries installed, lastTickAt and lastResult", async () => {
		await fixture();
		const s = await handleDaemonStatus({
			io,
			json: true,
			stateDir,
			platform: "linux",
			run: inactive,
			home: tmp,
		});
		const parsed = JSON.parse(out.join("\n"));
		expect(parsed).toMatchObject({
			installed: false,
			lastTickAt: "2026-12-16T10:00:00.000Z",
			lastResult: "conflict",
		});
		expect(s.conflict?.files).toHaveLength(2);
	});

	it("reports installed when the timer is enabled and never printed state", async () => {
		const s = await daemonSummary({ stateDir, platform: "linux", run: runner, home: tmp });
		expect(s.installed).toBe(true);
		expect(s.lastTickAt).toBeNull();
		expect(s.lastResult).toBeNull();
		expect(formatDaemonSummary(s)).toContain("last tick: never");
	});

	it("lists conflict paths without contents or control characters", async () => {
		await fixture();
		const s = await daemonSummary({ stateDir, platform: "win32" });
		const text = formatDaemonSummary(s).join("\n");
		expect(text).toContain("unsupported on win32");
		expect(text).toContain("policy/rules/10-a.md");
		expect(text).toContain("policy/mcp.yaml?[31m");
		expect(text).not.toContain("SECRET-BODY-TEXT");
		expect(text).not.toContain("\u001b");
	});

	it("tolerates a missing or corrupt conflict.json and an unqueryable scheduler", async () => {
		expect(await readConflict(stateDir)).toBeNull();
		await fs.writeFile(path.join(stateDir, "conflict.json"), "not json");
		expect(await readConflict(stateDir)).toBeNull();
		await fs.writeFile(path.join(stateDir, "conflict.json"), "[1]");
		expect(await readConflict(stateDir)).toBeNull();
		const boom: Runner = async () => {
			throw new Error("no systemctl");
		};
		const s = await daemonSummary({ stateDir, platform: "linux", run: boom, home: tmp });
		expect(s.installed).toBeNull();
		expect(formatDaemonSummary(s).join("\n")).toContain("installed: unknown");
	});

	it("prints the human form and the last error", async () => {
		await fs.writeFile(
			path.join(stateDir, "daemon-state.json"),
			JSON.stringify({ lastTickAt: "t", lastResult: "error", lastError: "push failed" }),
		);
		await handleDaemonStatus({ io, stateDir, platform: "linux", run: inactive, home: tmp });
		const text = out.join("\n");
		expect(text).toContain("installed: no");
		expect(text).toContain("last error: push failed");
	});
});

describe("ai-sync status Daemon section", () => {
	it("lists the last tick and conflict files", async () => {
		await fixture();
		await printDaemonSection({ io, stateDir, platform: "linux", run: inactive, home: tmp });
		const text = out.join("\n");
		expect(text).toContain("Daemon:");
		expect(text).toContain("last tick: 2026-12-16T10:00:00.000Z (conflict)");
		expect(text).toContain("policy/rules/10-a.md");
		expect(text).not.toContain("SECRET-BODY-TEXT");
	});
});

describe("daemon status --check", () => {
	it("exits 0 by default even when unhealthy", async () => {
		await fixture();
		await handleDaemonStatus({ io, stateDir, platform: "linux", run: inactive, home: tmp });
		expect(process.exitCode).toBeUndefined();
	});

	it("--check exits 1 when unhealthy", async () => {
		await fixture();
		await handleDaemonStatus({
			io,
			stateDir,
			platform: "linux",
			run: inactive,
			home: tmp,
			check: true,
		});
		expect(process.exitCode).toBe(1);
	});

	it("--check leaves the exit code alone when installed and clean", async () => {
		await fs.writeFile(
			path.join(stateDir, "daemon-state.json"),
			JSON.stringify({ lastTickAt: "t", lastResult: "idle" }),
		);
		await handleDaemonStatus({
			io,
			stateDir,
			platform: "linux",
			run: runner,
			home: tmp,
			check: true,
		});
		expect(process.exitCode).toBeUndefined();
	});
});

describe("daemon tick log rotation", () => {
	it("rotates an oversized log and leaves a small one alone", async () => {
		const logDir = path.join(tmp, "logs");
		await fs.mkdir(logDir, { recursive: true });
		await fs.writeFile(path.join(logDir, "daemon.out.log"), Buffer.alloc(1024 * 1024 + 1, 97));
		await fs.writeFile(path.join(logDir, "daemon.err.log"), "small");
		await handleDaemonTick({ repoPath: path.join(tmp, "no-repo"), logDir });
		const names = (await fs.readdir(logDir)).sort();
		expect(names).toEqual(["daemon.err.log", "daemon.out.log.1"]);
	});

	it("a rotation failure does not stop the tick", async () => {
		const notADir = path.join(tmp, "logs-file");
		await fs.writeFile(notADir, "x");
		const result = await handleDaemonTick({ repoPath: path.join(tmp, "no-repo"), logDir: notADir });
		expect(result.kind).toBeDefined();
	});
});
