import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	defaultRunner,
	installSystemd,
	LINGER_WARNING,
	planInstall,
	planUninstall,
	type Runner,
	type RunResult,
	renderUnits,
	type SystemdOptions,
	systemdStatus,
	uninstallSystemd,
	unitDir,
} from "../../../src/core/daemon/systemd.js";

const run = promisify(execFile);
let home: string;
let opts: SystemdOptions;
let calls: string[][];

/** Records commands; answers from `answers` keyed by "cmd arg1 arg2". Never executes anything. */
function recorder(answers: Record<string, Partial<RunResult>> = {}): Runner {
	return async (cmd, args) => {
		calls.push([cmd, ...args]);
		const a = answers[[cmd, ...args].join(" ")] ?? {};
		return { code: 0, stdout: "", stderr: "", ...a };
	};
}

beforeEach(async () => {
	home = await fs.mkdtemp(path.join(os.tmpdir(), "systemd-"));
	calls = [];
	opts = {
		node: "/home/u/.nvm/versions/node/v22/bin/node",
		cli: "/home/u/.ai-sync-cli/dist/cli.js",
		home,
		configHome: path.join(home, ".config"),
	};
});
afterEach(() => fs.rm(home, { recursive: true, force: true }));

describe("renderUnits", () => {
	it("timer has OnUnitActiveSec=5min and OnBootSec=1min", () => {
		const { timer } = renderUnits(opts);
		expect(timer).toContain("OnUnitActiveSec=5min");
		expect(timer).toContain("OnBootSec=1min");
		expect(timer).toContain("Unit=ai-sync.service");
		expect(timer).toContain("WantedBy=timers.target");
	});

	it("service ExecStart uses absolute node and cli and runs daemon tick", () => {
		const { service } = renderUnits(opts);
		expect(service).toContain(
			'ExecStart="/home/u/.nvm/versions/node/v22/bin/node" "/home/u/.ai-sync-cli/dist/cli.js" daemon tick',
		);
		expect(service).toContain("Type=oneshot");
		expect(service).toContain(
			'Environment="PATH=/home/u/.nvm/versions/node/v22/bin:/usr/local/bin',
		);
		expect(service).not.toMatch(/TOKEN|SECRET/);
	});

	it("uses seconds for intervals that are not whole minutes", () => {
		expect(renderUnits({ ...opts, intervalSec: 90 }).timer).toContain("OnUnitActiveSec=90s");
	});

	it("escapes quotes, percent and dollar in paths", () => {
		const { service } = renderUnits({ ...opts, node: '/o"p/100%/$x/node' });
		expect(service).toContain('"/o\\"p/100%%/$$x/node"');
	});

	it("does not double $ in Environment and rejects ':' in the node dir", () => {
		const { service } = renderUnits({ ...opts, node: "/o/$x/node" });
		expect(service).toContain('Environment="PATH=/o/$x:');
		expect(() => renderUnits({ ...opts, node: "/a:b/node" })).toThrow(/':'/);
	});

	it("rejects relative paths, control chars, bad unit names and bad intervals", () => {
		expect(() => renderUnits({ ...opts, node: "node" })).toThrow(/absolute/);
		expect(() => renderUnits({ ...opts, cli: "/a\nb" })).toThrow(/control/);
		expect(() => renderUnits({ ...opts, unit: "../x" })).toThrow(/invalid unit/);
		expect(() => renderUnits({ ...opts, intervalSec: 0 })).toThrow(/interval/);
	});

	it("passes systemd-analyze verify when available", async () => {
		const bin = await run("sh", ["-c", "command -v systemd-analyze"]).then(
			(r) => r.stdout.trim(),
			() => "",
		);
		if (!bin || process.platform !== "linux") return; // skipped: systemd-analyze not present
		const cli = path.join(home, "cli.js");
		await fs.writeFile(cli, "");
		const o = { ...opts, node: process.execPath, cli };
		const { service, timer } = renderUnits(o);
		await fs.writeFile(path.join(home, "ai-sync.service"), service);
		await fs.writeFile(path.join(home, "ai-sync.timer"), timer);
		await run(bin, [
			"verify",
			path.join(home, "ai-sync.service"),
			path.join(home, "ai-sync.timer"),
		]);
	});
});

describe("unitDir", () => {
	it("prefers an absolute XDG config home, else <home>/.config", () => {
		expect(unitDir({ home, configHome: "/x/cfg" })).toBe("/x/cfg/systemd/user");
		expect(unitDir({ home, configHome: "rel" })).toBe(path.join(home, ".config/systemd/user"));
	});
});

describe("plans", () => {
	it("install: daemon-reload then enable --now the timer", () => {
		const p = planInstall(opts);
		expect(p.timerFile).toBe(path.join(home, ".config/systemd/user/ai-sync.timer"));
		expect(p.commands.map((c) => c.args)).toEqual([
			["--user", "daemon-reload"],
			["--user", "enable", "--now", "ai-sync.timer"],
			["--user", "restart", "ai-sync.timer"],
		]);
	});

	it("uninstall: disable --now (tolerant), remove, then reload", () => {
		const p = planUninstall("ai-sync", opts);
		expect(p.commands).toEqual([
			{
				cmd: "systemctl",
				args: ["--user", "disable", "--now", "ai-sync.timer"],
				tolerateNotLoaded: true,
			},
		]);
		expect(p.afterRemove[0]?.args).toEqual(["--user", "daemon-reload"]);
		expect(() => planUninstall("a b")).toThrow(/invalid unit/);
	});
});

describe("installSystemd / uninstallSystemd (injected runner)", () => {
	it("writes both units under the hermetic config dir and issues only the planned commands", async () => {
		const plan = await installSystemd(opts, recorder());
		expect(await fs.readFile(plan.timerFile, "utf8")).toContain("OnUnitActiveSec=5min");
		expect(await fs.readFile(plan.serviceFile, "utf8")).toContain("daemon tick");
		expect(calls).toEqual([
			["systemctl", "--user", "daemon-reload"],
			["systemctl", "--user", "enable", "--now", "ai-sync.timer"],
			["systemctl", "--user", "restart", "ai-sync.timer"],
		]);
		expect(
			(await fs.readdir(path.dirname(plan.timerFile))).filter((f) => f.endsWith(".tmp")),
		).toEqual([]);
	});

	it("is idempotent", async () => {
		await installSystemd(opts, recorder());
		await installSystemd(opts, recorder());
		expect(calls.filter((c) => c[2] === "daemon-reload")).toHaveLength(2);
	});

	it("surfaces a failing systemctl", async () => {
		await expect(
			installSystemd(
				opts,
				recorder({
					"systemctl --user daemon-reload": { code: 1, stderr: "Failed to connect to bus" },
				}),
			),
		).rejects.toThrow(/daemon-reload failed: Failed to connect/);
	});

	it("uninstall disables, removes files, reloads; tolerates not-loaded", async () => {
		const plan = await installSystemd(opts, recorder());
		calls = [];
		await uninstallSystemd("ai-sync", {
			...opts,
			run: recorder({
				"systemctl --user disable --now ai-sync.timer": {
					code: 1,
					stderr: "Unit ai-sync.timer not loaded.",
				},
			}),
		});
		expect(calls.map((c) => c[2])).toEqual(["disable", "daemon-reload"]);
		await expect(fs.stat(plan.timerFile)).rejects.toThrow();
		await expect(fs.stat(plan.serviceFile)).rejects.toThrow();
	});

	it("uninstall does not treat a missing user bus as not-loaded", async () => {
		const plan = await installSystemd(opts, recorder());
		await expect(
			uninstallSystemd("ai-sync", {
				...opts,
				run: recorder({
					"systemctl --user disable --now ai-sync.timer": {
						code: 1,
						stderr: "Failed to connect to bus: No such file or directory",
					},
				}),
			}),
		).rejects.toThrow(/Failed to connect/);
		await expect(fs.stat(plan.timerFile)).resolves.toBeTruthy();
	});

	it("uninstall fails on an unexpected disable error and keeps the files", async () => {
		const plan = await installSystemd(opts, recorder());
		await expect(
			uninstallSystemd("ai-sync", {
				...opts,
				run: recorder({
					"systemctl --user disable --now ai-sync.timer": { code: 1, stderr: "boom" },
				}),
			}),
		).rejects.toThrow(/boom/);
		await expect(fs.stat(plan.timerFile)).resolves.toBeTruthy();
	});

	it("refuses off Linux without an injected runner", async () => {
		if (process.platform === "linux") return; // skipped: this host is Linux
		await expect(installSystemd(opts)).rejects.toThrow(/only available on Linux/);
	});
});

describe("systemdStatus", () => {
	const key = "loginctl show-user 1000 --property=Linger --value";

	it("reports linger: false and warns when linger is off", async () => {
		const s = await systemdStatus("ai-sync", recorder({ [key]: { stdout: "no\n" } }), 1000);
		expect(s).toEqual({ active: true, enabled: true, linger: false, warnings: [LINGER_WARNING] });
	});

	it("reports linger: true without warnings", async () => {
		const s = await systemdStatus("ai-sync", recorder({ [key]: { stdout: "yes\n" } }), 1000);
		expect(s.linger).toBe(true);
		expect(s.warnings).toEqual([]);
	});

	it("reports inactive/disabled when systemctl exits non-zero", async () => {
		const s = await systemdStatus(
			"ai-sync",
			recorder({
				"systemctl --user is-active ai-sync.timer": { code: 3 },
				"systemctl --user is-enabled ai-sync.timer": { code: 1 },
				[key]: { code: 1 },
			}),
			1000,
		);
		expect(s).toMatchObject({ active: false, enabled: false, linger: false });
	});

	it("only issues read-only commands", async () => {
		await systemdStatus("ai-sync", recorder(), 1000);
		expect(calls.map((c) => c.slice(0, 3).join(" "))).toEqual([
			"systemctl --user is-active",
			"systemctl --user is-enabled",
			"loginctl show-user 1000",
		]);
	});
});

describe("defaultRunner", () => {
	it("returns the exit code instead of throwing, and rejects when the binary is missing", async () => {
		expect((await defaultRunner("sh", ["-c", "exit 3"])).code).toBe(3);
		expect((await defaultRunner("sh", ["-c", "echo hi"])).stdout.trim()).toBe("hi");
		await expect(defaultRunner("definitely-not-a-binary-xyz", [])).rejects.toThrow();
	});
});
