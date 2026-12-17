import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULT_LABEL,
	installLaunchd,
	isNotLoadedError,
	type LaunchdOptions,
	launchdStatus,
	parseLaunchctlPrint,
	planInstall,
	planUninstall,
	plistPath,
	renderPlist,
	rotateLogs,
	uninstallLaunchd,
} from "../../../src/core/daemon/launchd.js";

const run = promisify(execFile);
let home: string;
let opts: LaunchdOptions;

beforeEach(async () => {
	home = await fs.mkdtemp(path.join(os.tmpdir(), "launchd-"));
	opts = {
		label: DEFAULT_LABEL,
		node: "/opt/homebrew/bin/node",
		cli: "/Users/me/.ai-sync-cli/dist/cli.js",
		intervalSec: 300,
		logDir: path.join(home, "logs"),
		home,
	};
});
afterEach(() => fs.rm(home, { recursive: true, force: true }));

describe("renderPlist", () => {
	it("contains StartInterval 300, RunAtLoad and absolute node and cli paths", () => {
		const xml = renderPlist(opts);
		expect(xml).toContain("<key>StartInterval</key>\n\t<integer>300</integer>");
		expect(xml).toContain("<key>RunAtLoad</key>\n\t<true/>");
		expect(xml).toContain("<string>/opt/homebrew/bin/node</string>");
		expect(xml).toContain("<string>/Users/me/.ai-sync-cli/dist/cli.js</string>");
		expect(xml).toContain("<string>daemon</string>\n\t\t<string>tick</string>");
		expect(xml).toContain(`<string>${DEFAULT_LABEL}</string>`);
	});

	it("puts the node directory first on PATH and carries no secrets-bearing env", () => {
		const xml = renderPlist(opts);
		expect(xml).toMatch(/<key>PATH<\/key>\s*<string>\/opt\/homebrew\/bin:/);
		expect(xml).toContain("/usr/bin");
		expect(xml).not.toMatch(/TOKEN|SECRET|KEY<\/key>/);
	});

	it("routes stdout and stderr into the log dir", () => {
		const xml = renderPlist(opts);
		expect(xml).toContain(`${opts.logDir}/daemon.out.log`);
		expect(xml).toContain(`${opts.logDir}/daemon.err.log`);
	});

	it("escapes XML metacharacters in paths", () => {
		const xml = renderPlist({ ...opts, cli: "/a&b/<x>/cli.js" });
		expect(xml).toContain("/a&amp;b/&lt;x&gt;/cli.js");
	});

	it("rejects relative paths, bad intervals and bad labels", () => {
		expect(() => renderPlist({ ...opts, node: "node" })).toThrow(/absolute/);
		expect(() => renderPlist({ ...opts, cli: "cli.js" })).toThrow(/absolute/);
		expect(() => renderPlist({ ...opts, logDir: "logs" })).toThrow(/absolute/);
		expect(() => renderPlist({ ...opts, intervalSec: 0 })).toThrow(/interval/);
		expect(() => renderPlist({ ...opts, intervalSec: 1.5 })).toThrow(/interval/);
		expect(() => renderPlist({ ...opts, label: "../evil" })).toThrow(/label/);
	});

	it.skipIf(process.platform !== "darwin")("passes plutil -lint on macOS", async () => {
		const file = path.join(home, "t.plist");
		await fs.writeFile(file, renderPlist(opts));
		const { stdout } = await run("plutil", ["-lint", file]);
		expect(stdout).toContain("OK");
	});
	if (process.platform !== "darwin") {
		it("plutil -lint and launchctl round trip are skipped: macOS only", () => {
			console.info("skipped plutil -lint and launchctl round trip: platform is not darwin");
			expect(process.platform).not.toBe("darwin");
		});
	}
});

describe("plans", () => {
	it("install plan is bootout then bootstrap gui/<uid>", () => {
		const plan = planInstall(opts, 501);
		expect(plan.label).toBe(DEFAULT_LABEL);
		expect(plan.plist).toBe(path.join(home, "Library/LaunchAgents", `${DEFAULT_LABEL}.plist`));
		expect(plan.commands).toEqual([
			{ args: ["bootout", `gui/501/${DEFAULT_LABEL}`], tolerateNotLoaded: true },
			{ args: ["bootstrap", "gui/501", plan.plist], tolerateNotLoaded: false },
		]);
	});

	it("uninstall plan is bootout (tolerant) and file removal", () => {
		const plan = planUninstall(DEFAULT_LABEL, home, 501);
		expect(plan.commands).toEqual([
			{ args: ["bootout", `gui/501/${DEFAULT_LABEL}`], tolerateNotLoaded: true },
		]);
		expect(plan.plist).toBe(plistPath(DEFAULT_LABEL, home));
	});

	it("recognises only not-loaded bootout failures", () => {
		expect(isNotLoadedError(3, "Boot-out failed: 3: No such process")).toBe(true);
		expect(isNotLoadedError(113, "Could not find service")).toBe(true);
		expect(isNotLoadedError(5, "Boot-out failed: 5: Input/output error")).toBe(false);
		expect(isNotLoadedError(1, "permission denied")).toBe(false);
	});

	it("parses launchctl print output", () => {
		expect(parseLaunchctlPrint("state = waiting\n\tlast exit code = 0\n")).toEqual({
			loaded: true,
			lastExit: 0,
		});
		expect(parseLaunchctlPrint("\tlast exit code = (never exited)\n")).toEqual({ loaded: true });
	});
});

describe("non-darwin guard", () => {
	it.skipIf(process.platform === "darwin")(
		"install refuses to run, writes nothing and leaves HOME untouched",
		async () => {
			await expect(installLaunchd(opts)).rejects.toThrow(/macOS/);
			await expect(fs.access(plistPath(DEFAULT_LABEL, home))).rejects.toThrow();
			await expect(launchdStatus(DEFAULT_LABEL)).rejects.toThrow(/macOS/);
		},
	);

	it("uninstall removes the plist file even off macOS without calling launchctl", async () => {
		const file = plistPath(DEFAULT_LABEL, home);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, renderPlist(opts));
		await uninstallLaunchd(DEFAULT_LABEL, { home, launchctl: false });
		await expect(fs.access(file)).rejects.toThrow();
		await uninstallLaunchd(DEFAULT_LABEL, { home, launchctl: false }); // idempotent
	});

	it.skipIf(process.platform === "darwin")("uninstall refuses launchctl off macOS", async () => {
		await expect(uninstallLaunchd(DEFAULT_LABEL, { home })).rejects.toThrow(/macOS/);
	});
});

describe.skipIf(process.platform !== "darwin")("darwin round trip", () => {
	it("installs, reports loaded, uninstalls with a test label", async () => {
		const label = `us.ai-sync.test${process.pid}`;
		const o = { ...opts, label, node: process.execPath, cli: "/usr/bin/true", intervalSec: 3600 };
		await installLaunchd(o);
		await installLaunchd(o); // idempotent
		expect((await launchdStatus(label)).loaded).toBe(true);
		await uninstallLaunchd(label, { home });
		expect((await launchdStatus(label)).loaded).toBe(false);
		await expect(fs.access(plistPath(label, home))).rejects.toThrow();
	});
});

describe("rotateLogs", () => {
	it("rotates files over the cap to .1 and keeps small ones", async () => {
		await fs.mkdir(opts.logDir, { recursive: true });
		const big = path.join(opts.logDir, "daemon.out.log");
		const small = path.join(opts.logDir, "daemon.err.log");
		await fs.writeFile(big, "x".repeat(200));
		await fs.writeFile(small, "ok");
		await fs.writeFile(`${big}.1`, "old");
		const rotated = await rotateLogs(opts.logDir, 100);
		expect(rotated).toEqual([big]);
		expect(await fs.readFile(`${big}.1`, "utf8")).toBe("x".repeat(200));
		await expect(fs.access(big)).rejects.toThrow();
		expect(await fs.readFile(small, "utf8")).toBe("ok");
	});

	it("is a no-op when the log dir does not exist", async () => {
		expect(await rotateLogs(path.join(home, "nope"), 10)).toEqual([]);
	});
});
