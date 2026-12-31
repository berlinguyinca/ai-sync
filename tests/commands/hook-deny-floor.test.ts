import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { handleDenyFloor } from "../../src/cli/commands/hook.js";
import { GAP_BLOCKED, OVERSIZE_BLOCKED } from "../core/policy/deny-floor-gaps.js";

const CLI = path.resolve(__dirname, "../../dist/cli.js");

function runHook(stdin: string, cwd?: string): { status: number | null; stderr: string } {
	const r = spawnSync("node", [CLI, "hook", "deny-floor"], {
		input: stdin,
		encoding: "utf-8",
		cwd,
		env: process.env,
	});
	return { status: r.status, stderr: r.stderr };
}

/** Exit status per command. Runs a few hooks at a time: one process each adds up to minutes. */
async function hookStatuses(commands: readonly string[]): Promise<Map<string, number | null>> {
	const statuses = new Map<string, number | null>();
	const queue = [...commands];
	const worker = async () => {
		for (let command = queue.shift(); command !== undefined; command = queue.shift()) {
			const child = spawn("node", [CLI, "hook", "deny-floor"], {
				stdio: ["pipe", "ignore", "ignore"],
			});
			const status = new Promise<number | null>((resolve, reject) => {
				child.on("error", reject);
				child.on("close", resolve);
			});
			child.stdin.end(bash(command));
			statuses.set(command, await status);
		}
	};
	await Promise.all(Array.from({ length: 6 }, worker));
	return statuses;
}

const bash = (command: string, extra: Record<string, unknown> = {}): string =>
	JSON.stringify({ tool_name: "Bash", tool_input: { command }, ...extra });

describe("ai-sync hook deny-floor (built CLI)", () => {
	beforeAll(() => {
		if (!fs.existsSync(CLI)) {
			execFileSync("npm", ["run", "build"], { cwd: path.dirname(path.dirname(CLI)) });
		}
	});

	it("blocks a recursive delete of home with exit 2 naming rm-root", () => {
		const r = runHook(bash("rm -rf ~"));
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("rm-root");
	});

	it("blocks even when the payload says permission_mode is bypassPermissions", () => {
		const r = runHook(bash("sudo rm -rf /", { permission_mode: "bypassPermissions" }));
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("rm-root");
	});

	it("still blocks when invoked with stray arguments or flags", () => {
		for (const extra of [["extra"], ["--bogus"]]) {
			const r = spawnSync("node", [CLI, "hook", "deny-floor", ...extra], {
				input: bash("rm -rf /"),
				encoding: "utf-8",
			});
			expect(r.status).toBe(2);
		}
	});

	it("blocks the shell-syntax forms of the root delete (#478) and allows benign look-alikes", async () => {
		const blocked = await hookStatuses(GAP_BLOCKED);
		expect(blocked.size).toBe(new Set(GAP_BLOCKED).size);
		for (const [command, status] of blocked) expect(status, command).toBe(2);
		const benign = ["echo '#'", "rm -rf ./build", "echo a#b; ls", "echo hi | sh", "su -c ls"];
		for (const [command, status] of await hookStatuses(benign)) expect(status, command).toBe(0);
	}, 120_000);

	it("blocks input over the matcher limits and names the limit (#519)", () => {
		for (const { command } of OVERSIZE_BLOCKED) {
			const r = runHook(bash(command));
			expect(r.status).toBe(2);
			expect(r.stderr).toMatch(/more than \d+ (characters|words)/);
		}
	});

	it("allows a harmless listing", () => {
		expect(runHook(bash("ls -la")).status).toBe(0);
	});

	it("ignores non-Bash tools", () => {
		const payload = JSON.stringify({ tool_name: "Read", tool_input: { file_path: "/etc/passwd" } });
		expect(runHook(payload).status).toBe(0);
	});

	it.each([
		["not json", "{nope"],
		["empty stdin", ""],
		["json array", "[]"],
		["Bash without command", JSON.stringify({ tool_name: "Bash", tool_input: {} })],
		[
			"Bash with non-string command",
			JSON.stringify({ tool_name: "Bash", tool_input: { command: 5 } }),
		],
		["missing tool_name", JSON.stringify({ tool_input: { command: "ls" } })],
	])("fails closed on malformed input: %s", (_name, input) => {
		expect(runHook(input).status).toBe(2);
	});

	it("resolves a bare force push against the current branch from payload cwd", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-git-"));
		const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
		git("init", "-q", "-b", "main");
		const r = runHook(bash("git push --force", { cwd: dir }));
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("force-push-main");
		git("checkout", "-q", "-b", "feature");
		expect(runHook(bash("git push --force", { cwd: dir })).status).toBe(0);
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

describe("handleDenyFloor", () => {
	it("returns exit 2 with a message on a floor command", async () => {
		const r = await handleDenyFloor(bash("rm -rf /"));
		expect(r.exit).toBe(2);
		expect(r.stderr).toContain("rm-root");
	});
	it("returns exit 0 on a harmless command", async () => {
		expect((await handleDenyFloor(bash("echo hi"))).exit).toBe(0);
	});
});
