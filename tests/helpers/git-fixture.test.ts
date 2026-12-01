import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertInsideTmp, createSyncFixture, type SyncFixture } from "./git-fixture.js";

const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

describe("createSyncFixture", () => {
	const made: SyncFixture[] = [];
	const make = async (opts?: Parameters<typeof createSyncFixture>[0]): Promise<SyncFixture> => {
		const f = await createSyncFixture(opts);
		made.push(f);
		return f;
	};

	afterEach(async () => {
		await Promise.all(made.splice(0).map((f) => f.cleanup()));
	});

	it("builds a bare remote and a clone with one initial commit on main", async () => {
		const f = await make();
		expect(git(f.remoteDir, "rev-parse", "--is-bare-repository")).toBe("true");
		expect(git(f.repoDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
		expect(git(f.repoDir, "rev-list", "--count", "HEAD")).toBe("1");
		expect(git(f.repoDir, "remote", "get-url", "origin")).toBe(f.remoteDir);
		expect(git(f.remoteDir, "rev-parse", "main")).toBe(git(f.repoDir, "rev-parse", "HEAD"));
	});

	it("makes a push from the clone visible in a second clone", async () => {
		const f = await make();
		fs.writeFileSync(path.join(f.repoDir, "a.txt"), "hello\n");
		git(f.repoDir, "add", "a.txt");
		git(f.repoDir, "commit", "-m", "add a");
		git(f.repoDir, "push", "origin", "main");

		const second = path.join(path.dirname(f.repoDir), "second");
		git(path.dirname(f.repoDir), "clone", f.remoteDir, second);
		expect(fs.readFileSync(path.join(second, "a.txt"), "utf-8")).toBe("hello\n");
	});

	it("creates requested env config dirs under home only", async () => {
		const f = await make({ envs: ["claude", "codex", "opencode", "pi"] });
		for (const rel of [".claude", ".codex", ".config/opencode", ".pi/agent"]) {
			expect(fs.statSync(path.join(f.home, rel)).isDirectory()).toBe(true);
		}
		const none = await make();
		expect(fs.existsSync(path.join(none.home, ".claude"))).toBe(false);
	});

	it("keeps everything inside os.tmpdir() and away from the real HOME", async () => {
		const f = await make();
		const tmp = fs.realpathSync(os.tmpdir());
		for (const p of [f.home, f.remoteDir, f.repoDir]) {
			expect(fs.realpathSync(p).startsWith(tmp + path.sep)).toBe(true);
		}
		expect(f.home).not.toBe(os.homedir());
	});

	it("cleanup removes the fixture root and is idempotent", async () => {
		const f = await createSyncFixture();
		const root = path.dirname(f.repoDir);
		expect(fs.existsSync(root)).toBe(true);
		await f.cleanup();
		expect(fs.existsSync(root)).toBe(false);
		await f.cleanup();
	});
});

describe("assertInsideTmp", () => {
	it("accepts paths under os.tmpdir()", () => {
		expect(() => assertInsideTmp(path.join(os.tmpdir(), "x", "y"))).not.toThrow();
	});

	it("throws for paths outside os.tmpdir()", () => {
		expect(() => assertInsideTmp(path.join(path.parse(os.tmpdir()).root, "nope"))).toThrow(
			/outside/,
		);
		expect(() => assertInsideTmp(path.join(os.tmpdir(), "..", "escape"))).toThrow(/outside/);
		expect(() => assertInsideTmp(os.tmpdir())).toThrow(/outside/);
	});
});
