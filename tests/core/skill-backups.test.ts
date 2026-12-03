import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleVerify } from "../../src/cli/commands/verify.js";
import { ClaudeEnvironment } from "../../src/core/environment.js";
import {
	BACKUP_DIR_RE,
	findSkillBackups,
	moveByCopy,
	relocateSkillBackups,
	treesMatch,
} from "../../src/core/skill-backups.js";
import { verifyEnvironment } from "../../src/core/verify/index.js";
import { getStateDir } from "../../src/platform/paths.js";

class TestClaude extends ClaudeEnvironment {
	constructor(private readonly dir: string) {
		super();
	}
	override getConfigDir(): string {
		return this.dir;
	}
}

const skill = (name: string) => `---\nname: ${name}\ndescription: does things\n---\nbody\n`;

let base: string;
let cfg: string;
let env: TestClaude;
let prevState: string | undefined;
let prevExit: number | string | undefined;

function write(rel: string, content: string) {
	const full = path.join(cfg, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content);
}

beforeEach(() => {
	base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-skillbak-")));
	cfg = path.join(base, ".claude");
	fs.mkdirSync(cfg, { recursive: true });
	env = new TestClaude(cfg);
	prevState = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = path.join(base, "state");
	prevExit = process.exitCode;
	write("CLAUDE.md", "# hello\n");
	write("skills/alpha/SKILL.md", skill("alpha"));
});

afterEach(() => {
	if (prevState === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = prevState;
	process.exitCode = prevExit;
	fs.rmSync(base, { recursive: true, force: true });
});

describe("BACKUP_DIR_RE", () => {
	it.each([
		"foo.pre-abc1234.bak",
		"foo.bak",
		"foo.bak.20260101",
		"foo.pre-abc1234",
		"foo.pre-0123456789abcdef.old",
	])("matches %s", (n) => expect(BACKUP_DIR_RE.test(n)).toBe(true));
	it.each([
		"pre-commit",
		"foo-pre-release",
		"bakery",
		"foo.pre-xyz",
		"foo.pre-abc12",
		"back.up",
	])("does not match %s", (n) => expect(BACKUP_DIR_RE.test(n)).toBe(false));
});

describe("findSkillBackups", () => {
	it("finds only matching dirs directly under skills", async () => {
		write("skills/foo.pre-abc1234.bak/SKILL.md", skill("foo"));
		write("skills/pre-commit/SKILL.md", skill("pre-commit"));
		write("skills/foo-pre-release/SKILL.md", skill("foo-pre-release"));
		write("skills/group/nested.bak/SKILL.md", skill("nested"));
		write("skills/file.bak", "just a file");
		const found = await findSkillBackups([env]);
		expect(found).toEqual([path.join(cfg, "skills", "foo.pre-abc1234.bak")]);
	});

	it("reports backup dirs under commands/ too", async () => {
		write("commands/foo.bak/SKILL.md", skill("foo"));
		expect(await findSkillBackups([env])).toEqual([path.join(cfg, "commands", "foo.bak")]);
	});

	it("includes symlinks to directories but ignores broken links and links to files", async () => {
		const real = path.join(base, "real-dir");
		fs.mkdirSync(real);
		fs.writeFileSync(path.join(base, "real-file"), "x");
		fs.mkdirSync(path.join(cfg, "skills"), { recursive: true });
		fs.symlinkSync(real, path.join(cfg, "skills", "dirlink.bak"));
		fs.symlinkSync(path.join(base, "real-file"), path.join(cfg, "skills", "filelink.bak"));
		fs.symlinkSync(path.join(base, "nope"), path.join(cfg, "skills", "broken.bak"));
		expect(await findSkillBackups([env])).toEqual([path.join(cfg, "skills", "dirlink.bak")]);
	});

	it("returns empty when no skills dir exists", async () => {
		fs.rmSync(path.join(cfg, "skills"), { recursive: true });
		expect(await findSkillBackups([env])).toEqual([]);
	});
});

describe("relocateSkillBackups", () => {
	it("moves a dir with its contents and never overwrites an existing destination", async () => {
		write("skills/foo.bak/SKILL.md", skill("foo"));
		write("skills/foo.bak/sub/x.txt", "x");
		const dest = path.join(base, "dest");
		fs.mkdirSync(path.join(dest, "foo.bak"), { recursive: true });
		fs.writeFileSync(path.join(dest, "foo.bak", "keep.txt"), "keep");
		const { moved: movedEntries, failed } = await relocateSkillBackups(
			[path.join(cfg, "skills", "foo.bak")],
			dest,
		);
		expect(failed).toEqual([]);
		const moved = movedEntries.map((m) => m.to);
		expect(movedEntries[0]?.from).toBe(path.join(cfg, "skills", "foo.bak"));
		expect(moved).toHaveLength(1);
		expect(fs.existsSync(path.join(cfg, "skills", "foo.bak"))).toBe(false);
		expect(fs.readFileSync(path.join(dest, "foo.bak", "keep.txt"), "utf8")).toBe("keep");
		expect(fs.readFileSync(path.join(moved[0] as string, "sub", "x.txt"), "utf8")).toBe("x");
		expect(path.dirname(moved[0] as string)).toBe(dest);
	});

	it("records a non-EXDEV rename failure and keeps the source", async () => {
		write("skills/foo.bak/SKILL.md", skill("foo"));
		const src = path.join(cfg, "skills", "foo.bak");
		const eacces = async () => {
			throw Object.assign(new Error("denied"), { code: "EACCES" });
		};
		const res = await relocateSkillBackups([src], path.join(base, "dest"), eacces);
		expect(res.moved).toEqual([]);
		expect(res.failed).toHaveLength(1);
		expect(res.failed[0]?.path).toBe(src);
		expect(res.failed[0]?.error).toMatch(/denied/);
		expect(fs.existsSync(path.join(src, "SKILL.md"))).toBe(true);
	});

	it("falls back to copy+verify+remove when rename reports EXDEV", async () => {
		write("skills/foo.bak/SKILL.md", skill("foo"));
		write("skills/foo.bak/sub/x.txt", "x");
		const src = path.join(cfg, "skills", "foo.bak");
		const exdev = async () => {
			throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
		};
		const res = await relocateSkillBackups([src], path.join(base, "dest"), exdev);
		expect(res.failed).toEqual([]);
		expect(fs.existsSync(src)).toBe(false);
		const to = res.moved[0]?.to as string;
		expect(fs.readFileSync(path.join(to, "sub", "x.txt"), "utf8")).toBe("x");
	});

	it("continues past a failure and reports it; a vanished source is a failure entry", async () => {
		write("skills/a.bak/SKILL.md", skill("a"));
		write("skills/c.bak/SKILL.md", skill("c"));
		const a = path.join(cfg, "skills", "a.bak");
		const gone = path.join(cfg, "skills", "b.bak");
		const c = path.join(cfg, "skills", "c.bak");
		const res = await relocateSkillBackups([a, gone, c], path.join(base, "dest"));
		expect(res.moved.map((m) => m.from)).toEqual([a, c]);
		expect(res.failed).toHaveLength(1);
		expect(res.failed[0]?.path).toBe(gone);
		expect(fs.existsSync(a)).toBe(false);
		expect(fs.existsSync(c)).toBe(false);
	});

	it("moves a path reachable twice (symlinked skills dir) only once", async () => {
		write("skills/foo.bak/SKILL.md", skill("foo"));
		const other = path.join(base, ".other");
		fs.mkdirSync(other);
		fs.symlinkSync(path.join(cfg, "skills"), path.join(other, "skills"));
		const via = path.join(other, "skills", "foo.bak");
		const direct = path.join(cfg, "skills", "foo.bak");
		const res = await relocateSkillBackups([direct, via], path.join(base, "dest"));
		expect(res.failed).toEqual([]);
		expect(res.moved).toHaveLength(1);
		expect(res.moved[0]?.from).toBe(direct);
	});
});

describe("moveByCopy (EXDEV fallback)", () => {
	it("copies, verifies and removes the source, preserving symlinks", async () => {
		write("skills/foo.bak/SKILL.md", skill("foo"));
		write("skills/foo.bak/sub/x.txt", "x");
		const src = path.join(cfg, "skills", "foo.bak");
		fs.symlinkSync("SKILL.md", path.join(src, "link"));
		const dest = path.join(base, "dest", "foo.bak");
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		await moveByCopy(src, dest);
		expect(fs.existsSync(src)).toBe(false);
		expect(fs.readFileSync(path.join(dest, "sub", "x.txt"), "utf8")).toBe("x");
		expect(fs.readlinkSync(path.join(dest, "link"))).toBe("SKILL.md");
	});

	it("refuses to overwrite an existing destination and keeps the source", async () => {
		write("skills/foo.bak/SKILL.md", skill("foo"));
		const src = path.join(cfg, "skills", "foo.bak");
		const dest = path.join(base, "dest");
		fs.mkdirSync(dest, { recursive: true });
		await expect(moveByCopy(src, dest)).rejects.toThrow(/exists/);
		expect(fs.existsSync(path.join(src, "SKILL.md"))).toBe(true);
	});
});

describe("treesMatch content", () => {
	it("detects same-size files with different content", async () => {
		const a = path.join(base, "ca");
		const b = path.join(base, "cb");
		fs.mkdirSync(a);
		fs.mkdirSync(b);
		fs.writeFileSync(path.join(a, "f"), "abc");
		fs.writeFileSync(path.join(b, "f"), "abd");
		expect(await treesMatch(a, b)).toBe(false);
		fs.writeFileSync(path.join(b, "f"), "abc");
		expect(await treesMatch(a, b)).toBe(true);
	});
});

describe("treesMatch", () => {
	it("detects missing files, size and type differences", async () => {
		const a = path.join(base, "a");
		const b = path.join(base, "b");
		for (const d of [a, b]) fs.mkdirSync(path.join(d, "sub"), { recursive: true });
		fs.writeFileSync(path.join(a, "sub", "f"), "123");
		fs.writeFileSync(path.join(b, "sub", "f"), "123");
		expect(await treesMatch(a, b)).toBe(true);
		fs.writeFileSync(path.join(b, "sub", "f"), "1234");
		expect(await treesMatch(a, b)).toBe(false);
		fs.writeFileSync(path.join(b, "sub", "f"), "123");
		fs.writeFileSync(path.join(b, "extra"), "");
		expect(await treesMatch(a, b)).toBe(false);
		fs.rmSync(path.join(b, "extra"));
		fs.rmSync(path.join(b, "sub", "f"));
		fs.mkdirSync(path.join(b, "sub", "f"));
		expect(await treesMatch(a, b)).toBe(false);
	});
});

describe("verify integration", () => {
	it("reports BACKUP_IN_SKILL_DIR and passes after --fix-backups", async () => {
		write("skills/foo.pre-abc1234.bak/SKILL.md", skill("foo"));
		write("skills/pre-commit/SKILL.md", skill("pre-commit"));
		const before = await verifyEnvironment(env);
		expect(before.ok).toBe(false);
		const issue = before.errors.find((e) => e.code === "BACKUP_IN_SKILL_DIR");
		expect(issue?.path).toBe(path.join("skills", "foo.pre-abc1234.bak"));
		// the backup must not also produce noisy skill errors
		expect(before.errors.every((e) => e.code === "BACKUP_IN_SKILL_DIR")).toBe(true);

		const out: string[] = [];
		const log = console.log;
		console.log = (...a: unknown[]) => out.push(a.join(" "));
		try {
			await handleVerify({ json: true, fixBackups: true }, [env]);
		} finally {
			console.log = log;
		}
		expect(process.exitCode).toBe(0);
		expect(fs.existsSync(path.join(cfg, "skills", "foo.pre-abc1234.bak"))).toBe(false);
		expect(fs.existsSync(path.join(cfg, "skills", "pre-commit", "SKILL.md"))).toBe(true);
		const root = path.join(getStateDir(), "backups", "skills");
		const stamps = fs.readdirSync(root);
		expect(stamps).toHaveLength(1);
		const files = fs.readdirSync(path.join(root, stamps[0] as string));
		expect(files).toHaveLength(1);
		expect(
			fs.existsSync(path.join(root, stamps[0] as string, files[0] as string, "SKILL.md")),
		).toBe(true);
		expect(fs.statSync(getStateDir()).mode & 0o777).toBe(0o700);
		expect((await verifyEnvironment(env)).ok).toBe(true);
	});

	it("without --fix-backups exits 1 and leaves the dir", async () => {
		write("skills/foo.bak/SKILL.md", skill("foo"));
		const log = console.log;
		console.log = () => undefined;
		try {
			await handleVerify({ json: false, fixBackups: false }, [env]);
		} finally {
			console.log = log;
		}
		expect(process.exitCode).toBe(1);
		expect(fs.existsSync(path.join(cfg, "skills", "foo.bak"))).toBe(true);
	});
});

const repoRoot = path.resolve(__dirname, "../..");
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-skillbak-lock-"));
const lockBundle = path.join(bundleDir, "lock.cjs");

describe("--fix-backups lock", () => {
	beforeAll(async () => {
		await build({
			entryPoints: [path.join(repoRoot, "src/core/lock.ts")],
			bundle: true,
			platform: "node",
			format: "cjs",
			outfile: lockBundle,
			logLevel: "error",
		});
	});
	afterAll(() => {
		fs.rmSync(bundleDir, { recursive: true, force: true });
	});

	it("exits 75 and moves nothing while another process holds the sync lock", async () => {
		write("skills/foo.bak/SKILL.md", skill("foo"));
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const { withSyncLock } = require(${JSON.stringify(lockBundle)});
withSyncLock(${JSON.stringify(base)}, async () => {
  console.log("held");
  await new Promise((r) => setTimeout(r, 30000));
});`,
			],
			{ env: { ...process.env }, stdio: ["ignore", "pipe", "inherit"] },
		);
		try {
			await new Promise<void>((resolve, reject) => {
				holder.stdout?.on("data", (d) => String(d).includes("held") && resolve());
				holder.on("error", reject);
				holder.on("close", () => reject(new Error("holder exited")));
			});
			const err = console.error;
			const errs: string[] = [];
			console.error = (...a: unknown[]) => errs.push(a.join(" "));
			try {
				await handleVerify({ json: true, fixBackups: true, lockTimeoutMs: 300 }, [env]);
			} finally {
				console.error = err;
			}
			expect(process.exitCode).toBe(75);
			expect(errs.join("\n")).toMatch(/lock/i);
			expect(fs.existsSync(path.join(cfg, "skills", "foo.bak", "SKILL.md"))).toBe(true);
		} finally {
			holder.kill("SIGKILL");
		}
	}, 20_000);
});
