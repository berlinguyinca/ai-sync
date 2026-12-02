import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WriteError, writeOwned } from "../../../src/core/policy/write.js";
import { getStateDir } from "../../../src/platform/paths.js";

let root: string;
let dir: string;
let backupRoot: string;
let prevXdgState: string | undefined;

beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-write-")));
	dir = path.join(root, "cfg");
	prevXdgState = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = path.join(root, "state");
	backupRoot = path.join(getStateDir(), "backups", "policy", "ts", "claude");
	await fs.mkdir(dir, { recursive: true });
});

afterEach(async () => {
	if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = prevXdgState;
	await fs.rm(root, { recursive: true, force: true });
});

const read = (f: string) => fs.readFile(f, "utf-8");

describe("writeOwned json", () => {
	const original = `{\n  "model": "opus",\n  "permissions": {\n    "allow": ["Bash(ls)"]\n  },\n  "theme": "dark"\n}\n`;

	it("keeps model and theme and replaces only permissions, byte-for-byte elsewhere", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, original);
		const res = await writeOwned({
			file,
			format: "json",
			owned: ["permissions"],
			next: { permissions: { allow: ["Bash(git status)"] } },
			backupRoot,
		});
		expect(res.changed).toBe(true);
		expect(await read(file)).toBe(
			`{\n  "model": "opus",\n  "permissions": {\n    "allow": [\n      "Bash(git status)"\n    ]\n  },\n  "theme": "dark"\n}\n`,
		);
	});

	it("keeps comments, tab indentation and key order", async () => {
		const file = path.join(dir, "settings.json");
		const text = `{\n\t// my model\n\t"model": "opus",\n\t"env": {"A": "1"},\n\t"hooks": {}\n}\n`;
		await fs.writeFile(file, text);
		await writeOwned({
			file,
			format: "json",
			owned: ["hooks"],
			next: { hooks: { Stop: [] } },
			backupRoot,
		});
		const out = await read(file);
		expect(
			out.startsWith(`{\n\t// my model\n\t"model": "opus",\n\t"env": {"A": "1"},\n\t"hooks": {`),
		).toBe(true);
		expect(JSON.parse(out.replace("// my model", "")).hooks).toEqual({ Stop: [] });
	});

	it("appends a missing owned key and removes owned keys absent from next", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `{\n  "model": "opus",\n  "hooks": {"x": 1}\n}\n`);
		await writeOwned({
			file,
			format: "json",
			owned: ["permissions", "hooks"],
			next: { permissions: { deny: [] } },
			backupRoot,
		});
		expect(JSON.parse(await read(file))).toEqual({ model: "opus", permissions: { deny: [] } });
	});

	it("creates an absent file without a backup", async () => {
		const file = path.join(dir, "new", "settings.json");
		const res = await writeOwned({
			file,
			format: "json",
			owned: ["permissions"],
			next: { permissions: { allow: [] } },
			backupRoot,
		});
		expect(res.changed).toBe(true);
		expect(res.backupPath).toBeUndefined();
		expect(JSON.parse(await read(file))).toEqual({ permissions: { allow: [] } });
		expect((await read(file)).endsWith("\n")).toBe(true);
		await expect(fs.stat(backupRoot)).rejects.toThrow();
	});

	it("is a no-op when nothing changes: no write, no backup", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, original);
		const before = await fs.stat(file);
		const res = await writeOwned({
			file,
			format: "json",
			owned: ["permissions"],
			next: { permissions: { allow: ["Bash(ls)"] } },
			backupRoot,
		});
		expect(res).toEqual({ changed: false });
		expect((await fs.stat(file)).ino).toBe(before.ino);
		await expect(fs.stat(backupRoot)).rejects.toThrow();
	});

	it("fails closed on unparseable existing content", async () => {
		const file = path.join(dir, "settings.json");
		const broken = `{ "model": "opus", `;
		await fs.writeFile(file, broken);
		await expect(
			writeOwned({
				file,
				format: "json",
				owned: ["permissions"],
				next: { permissions: {} },
				backupRoot,
			}),
		).rejects.toBeInstanceOf(WriteError);
		expect(await read(file)).toBe(broken);
		await expect(fs.stat(backupRoot)).rejects.toThrow();
	});

	it("fails closed when the root is not an object", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, "[1,2]\n");
		await expect(
			writeOwned({ file, format: "json", owned: ["a"], next: { a: 1 }, backupRoot }),
		).rejects.toBeInstanceOf(WriteError);
		expect(await read(file)).toBe("[1,2]\n");
	});

	it("rejects a next value that is not an object", async () => {
		const file = path.join(dir, "settings.json");
		await expect(
			writeOwned({ file, format: "json", owned: ["a"], next: "str", backupRoot }),
		).rejects.toBeInstanceOf(WriteError);
	});

	it("rejects next keys that are not declared owned", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `{"model":"opus"}\n`);
		await expect(
			writeOwned({
				file,
				format: "json",
				owned: ["permissions"],
				next: { model: "x" },
				backupRoot,
			}),
		).rejects.toBeInstanceOf(WriteError);
		expect(await read(file)).toBe(`{"model":"opus"}\n`);
	});

	it("a custom merge replaces the default merge and is still validated", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `{"model":"opus"}\n`);
		await writeOwned({
			file,
			format: "json",
			owned: ["hooks"],
			next: { n: 1 },
			backupRoot,
			merge: (_cur, next) => `{"model":"opus","hooks":${JSON.stringify(next)}}\n`,
		});
		expect(JSON.parse(await read(file))).toEqual({ model: "opus", hooks: { n: 1 } });
		await expect(
			writeOwned({
				file,
				format: "json",
				owned: ["hooks"],
				next: {},
				backupRoot,
				merge: () => "{not json",
			}),
		).rejects.toBeInstanceOf(WriteError);
		expect(JSON.parse(await read(file)).hooks).toEqual({ n: 1 });
	});

	it("a custom merge that clobbers non-owned keys is rejected", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `{"model":"opus"}\n`);
		await expect(
			writeOwned({
				file,
				format: "json",
				owned: ["hooks"],
				next: {},
				backupRoot,
				merge: () => `{"hooks":{}}\n`,
			}),
		).rejects.toBeInstanceOf(WriteError);
		expect(await read(file)).toBe(`{"model":"opus"}\n`);
	});
});

describe("writeOwned toml", () => {
	const original = [
		`# my codex config`,
		`model = "gpt-5"`,
		`approval_policy = "never" # keep`,
		``,
		`[tui]`,
		`theme = "dark"`,
		``,
		`[mcp_servers.old]`,
		`command = "old"`,
		`args = [`,
		`  "a",`,
		`  "b",`,
		`]`,
		``,
		`[profiles.x]`,
		`note = """`,
		`[mcp_servers.fake]`,
		`"""`,
		``,
	].join("\n");

	it("replaces owned tables in place and leaves everything else byte-identical", async () => {
		const file = path.join(dir, "config.toml");
		await fs.writeFile(file, original);
		const res = await writeOwned({
			file,
			format: "toml",
			owned: ["mcp_servers"],
			next: { mcp_servers: { fresh: { command: "npx", args: ["-y", "x"] } } },
			backupRoot,
		});
		expect(res.changed).toBe(true);
		const out = await read(file);
		const parsed = parseToml(out) as Record<string, unknown>;
		expect(parsed.mcp_servers).toEqual({ fresh: { command: "npx", args: ["-y", "x"] } });
		expect((parsed.profiles as { x: { note: string } }).x.note).toBe("[mcp_servers.fake]\n");
		expect(
			out.startsWith(
				`# my codex config\nmodel = "gpt-5"\napproval_policy = "never" # keep\n\n[tui]\ntheme = "dark"\n\n`,
			),
		).toBe(true);
		expect(out).toContain(`[profiles.x]\nnote = """\n[mcp_servers.fake]\n"""\n`);
		expect(out).not.toContain(`command = "old"`);
	});

	it("replaces an owned root key and keeps its comment-free neighbours", async () => {
		const file = path.join(dir, "config.toml");
		await fs.writeFile(file, original);
		await writeOwned({
			file,
			format: "toml",
			owned: ["approval_policy"],
			next: { approval_policy: "on-request" },
			backupRoot,
		});
		const out = await read(file);
		expect((parseToml(out) as Record<string, unknown>).approval_policy).toBe("on-request");
		expect(out).toContain(`model = "gpt-5"`);
		expect(out).toContain(`[mcp_servers.old]\ncommand = "old"`);
	});

	it("inserts root keys before the first table", async () => {
		const file = path.join(dir, "config.toml");
		await fs.writeFile(file, `[tui]\ntheme = "dark"\n`);
		await writeOwned({
			file,
			format: "toml",
			owned: ["approval_policy"],
			next: { approval_policy: "never" },
			backupRoot,
		});
		const parsed = parseToml(await read(file)) as Record<string, unknown>;
		expect(parsed.approval_policy).toBe("never");
		expect(parsed.tui).toEqual({ theme: "dark" });
	});

	it("removes owned tables absent from next", async () => {
		const file = path.join(dir, "config.toml");
		await fs.writeFile(file, original);
		await writeOwned({ file, format: "toml", owned: ["mcp_servers"], next: {}, backupRoot });
		const parsed = parseToml(await read(file)) as Record<string, unknown>;
		expect(parsed.mcp_servers).toBeUndefined();
		expect(parsed.model).toBe("gpt-5");
	});

	it("removes multi-line and inline-table root statements it owns", async () => {
		const file = path.join(dir, "config.toml");
		await fs.writeFile(file, `a = [\n  1,\n  [2],\n]\nb = { x = 1 }\nc = "keep"\n`);
		await writeOwned({ file, format: "toml", owned: ["a", "b"], next: {}, backupRoot });
		expect(await read(file)).toBe(`c = "keep"\n`);
	});

	it("creates an absent file", async () => {
		const file = path.join(dir, "config.toml");
		await writeOwned({
			file,
			format: "toml",
			owned: ["mcp_servers"],
			next: { mcp_servers: { a: { command: "x" } } },
			backupRoot,
		});
		expect(parseToml(await read(file))).toEqual({ mcp_servers: { a: { command: "x" } } });
	});

	it("handles array-of-tables headers and CRLF files", async () => {
		const file = path.join(dir, "config.toml");
		await fs.writeFile(
			file,
			`model = "m"\r\n\r\n[[hooks]]\r\nname = "a"\r\n\r\n[[hooks]]\r\nname = "b"\r\n`,
		);
		await writeOwned({
			file,
			format: "toml",
			owned: ["hooks"],
			next: { hooks: [{ name: "z" }] },
			backupRoot,
		});
		const out = await read(file);
		expect(out.startsWith(`model = "m"\r\n`)).toBe(true);
		expect(parseToml(out)).toEqual({ model: "m", hooks: [{ name: "z" }] });
		expect(out.replaceAll("\r\n", "")).not.toContain("\n");
	});

	it("throws on invalid merged TOML and leaves the original byte-identical", async () => {
		const file = path.join(dir, "config.toml");
		await fs.writeFile(file, original);
		await expect(
			writeOwned({
				file,
				format: "toml",
				owned: ["mcp_servers"],
				next: {},
				backupRoot,
				merge: () => "this is = = not toml\n",
			}),
		).rejects.toBeInstanceOf(WriteError);
		expect(await read(file)).toBe(original);
		await expect(fs.stat(backupRoot)).rejects.toThrow();
	});

	it("fails closed on an unparseable existing file", async () => {
		const file = path.join(dir, "config.toml");
		await fs.writeFile(file, `model = \n[`);
		await expect(
			writeOwned({ file, format: "toml", owned: ["mcp_servers"], next: {}, backupRoot }),
		).rejects.toBeInstanceOf(WriteError);
		expect(await read(file)).toBe(`model = \n[`);
	});
});

describe("writeOwned toml edge cases", () => {
	const run = async (text: string, owned: string[], next: Record<string, unknown>) => {
		const file = path.join(dir, "config.toml");
		await fs.writeFile(file, text);
		await writeOwned({ file, format: "toml", owned, next, backupRoot });
		return read(file);
	};

	it("handles dotted keys, literal and escaped strings, quoted headers and header comments", async () => {
		const keep = [
			`s = 'it is # not a comment [x]'`,
			`e = "say \\"hi\\" # still string"`,
			`ml = '''`,
			`[fake]`,
			`'''`,
			`ml2 = """\\`,
			`  x \\""" y"""`,
			``,
			`[keep]`,
			`v = [ [1, 2], { z = 3 } ]`,
			``,
		].join("\n");
		const text = `a.b = 1\n${keep.split("\n[keep]")[0]}\n\n["quoted.key"] # trailing comment\nk = 1\n\n[keep]\nv = [ [1, 2], { z = 3 } ]\n`;
		const out = await run(text, ["a", "quoted.key"], {});
		expect(out).toBe(`${keep.split("\n[keep]")[0]}\n\n[keep]\nv = [ [1, 2], { z = 3 } ]\n`);
		expect(parseToml(out)).toMatchObject({ keep: { v: [[1, 2], { z: 3 }] } });
	});

	it("preserves a missing trailing newline when only removing", async () => {
		expect(await run("a = 1\nb = 2", ["a"], {})).toBe("b = 2");
	});

	it("inserts new root keys without touching unchanged owned tables", async () => {
		const text = `[mcp_servers.a]\ncommand = "x" # note\n`;
		expect(await run(text, ["approval"], { approval: "never" })).toBe(
			`approval = "never"\n\n${text}`,
		);
	});

	it("rejects values TOML cannot represent", async () => {
		const file = path.join(dir, "config.toml");
		await expect(
			writeOwned({
				file,
				format: "toml",
				owned: ["a"],
				next: { a: { n: 1n, u: Symbol("x") } },
				backupRoot,
			}),
		).rejects.toBeInstanceOf(WriteError);
	});

	it("keeps comments attached to neighbouring tables when one is removed", async () => {
		const text = "[a]\nx = 1\n\n# about b\n[b]\ny = 2\n";
		expect(await run(text, ["a"], {})).toBe("# about b\n[b]\ny = 2\n");
	});
});

describe("writeOwned markdown", () => {
	const block = (id: string, body: string) =>
		`<!-- ai-sync:rule ${id} -->\n${body}\n<!-- /ai-sync:rule -->`;

	it("replaces owned blocks in place and keeps hand-written text", async () => {
		const file = path.join(dir, "CLAUDE.md");
		await fs.writeFile(
			file,
			`# Mine\n\nhand written\n\n${block("a", "old a")}\n\nmiddle\n\n${block("b", "old b")}\n\ntail\n`,
		);
		await writeOwned({
			file,
			format: "markdown",
			owned: ["a", "b"],
			next: `${block("a", "new a")}\n\n${block("b", "new b")}\n`,
			backupRoot,
		});
		expect(await read(file)).toBe(
			`# Mine\n\nhand written\n\n${block("a", "new a")}\n\nmiddle\n\n${block("b", "new b")}\n\ntail\n`,
		);
	});

	it("removes owned blocks absent from next and appends new ones", async () => {
		const file = path.join(dir, "CLAUDE.md");
		await fs.writeFile(file, `intro\n\n${block("a", "old a")}\n\ntail\n`);
		await writeOwned({
			file,
			format: "markdown",
			owned: ["a", "c"],
			next: `${block("c", "new c")}\n`,
			backupRoot,
		});
		const out = await read(file);
		expect(out).not.toContain("old a");
		expect(out.startsWith("intro\n\n")).toBe(true);
		expect(out).toContain("tail\n");
		expect(out.trimEnd().endsWith(block("c", "new c"))).toBe(true);
	});

	it("creates an absent file from next", async () => {
		const file = path.join(dir, "AGENTS.md");
		await writeOwned({
			file,
			format: "markdown",
			owned: ["a"],
			next: `${block("a", "x")}\n`,
			backupRoot,
		});
		expect(await read(file)).toBe(`${block("a", "x")}\n`);
	});

	it("leaves unowned blocks alone", async () => {
		const file = path.join(dir, "CLAUDE.md");
		await fs.writeFile(file, `${block("keep", "k")}\n\n${block("a", "old")}\n`);
		await writeOwned({
			file,
			format: "markdown",
			owned: ["a"],
			next: `${block("a", "new")}\n`,
			backupRoot,
		});
		expect(await read(file)).toBe(`${block("keep", "k")}\n\n${block("a", "new")}\n`);
	});

	it("fails closed on unbalanced markers in the existing file", async () => {
		const file = path.join(dir, "CLAUDE.md");
		const broken = `<!-- ai-sync:rule a -->\nno close\n`;
		await fs.writeFile(file, broken);
		await expect(
			writeOwned({
				file,
				format: "markdown",
				owned: ["a"],
				next: `${block("a", "x")}\n`,
				backupRoot,
			}),
		).rejects.toBeInstanceOf(WriteError);
		expect(await read(file)).toBe(broken);
	});

	it("rejects next containing a block that is not owned", async () => {
		const file = path.join(dir, "CLAUDE.md");
		await expect(
			writeOwned({
				file,
				format: "markdown",
				owned: ["a"],
				next: `${block("z", "x")}\n`,
				backupRoot,
			}),
		).rejects.toBeInstanceOf(WriteError);
	});
});

describe("writeOwned text", () => {
	it("owns the whole file", async () => {
		const file = path.join(dir, "rules", "ai-sync.rules");
		await writeOwned({ file, format: "text", owned: [], next: "one\n", backupRoot });
		expect(await read(file)).toBe("one\n");
		const res = await writeOwned({ file, format: "text", owned: [], next: "two\n", backupRoot });
		expect(res.changed).toBe(true);
		expect(await read(file)).toBe("two\n");
		expect(await read(res.backupPath as string)).toBe("one\n");
	});

	it("requires a string", async () => {
		await expect(
			writeOwned({
				file: path.join(dir, "x"),
				format: "text",
				owned: [],
				next: { a: 1 },
				backupRoot,
			}),
		).rejects.toBeInstanceOf(WriteError);
	});
});

describe("writeOwned safety", () => {
	it("backs up the previous content outside the config dir with private modes", async () => {
		const file = path.join(dir, "settings.json");
		const prev = `{"model":"opus"}\n`;
		await fs.writeFile(file, prev);
		const res = await writeOwned({
			file,
			format: "json",
			owned: ["hooks"],
			next: { hooks: {} },
			backupRoot,
		});
		const backup = res.backupPath as string;
		expect(backup.startsWith(backupRoot + path.sep)).toBe(true);
		expect(await read(backup)).toBe(prev);
		expect((await fs.stat(backup)).mode & 0o777).toBe(0o600);
		expect((await fs.stat(backupRoot)).mode & 0o777).toBe(0o700);
	});

	it("does not overwrite an earlier backup with the same name", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `{"a":1}\n`);
		const r1 = await writeOwned({ file, format: "json", owned: ["a"], next: { a: 2 }, backupRoot });
		const r2 = await writeOwned({ file, format: "json", owned: ["a"], next: { a: 3 }, backupRoot });
		expect(r1.backupPath).not.toBe(r2.backupPath);
		expect(await read(r1.backupPath as string)).toBe(`{"a":1}\n`);
		expect(await read(r2.backupPath as string)).toBe(`{"a":2}\n`);
	});

	it("refuses a backup root inside the directory of the target", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `{"a":1}\n`);
		await expect(
			writeOwned({
				file,
				format: "json",
				owned: ["a"],
				next: { a: 2 },
				backupRoot: path.join(dir, "backups"),
			}),
		).rejects.toBeInstanceOf(WriteError);
		expect(await read(file)).toBe(`{"a":1}\n`);
	});

	it("writes through a symlink and keeps the symlink", async () => {
		const real = path.join(root, "real", "settings.json");
		await fs.mkdir(path.dirname(real), { recursive: true });
		await fs.writeFile(real, `{"model":"opus"}\n`);
		const link = path.join(dir, "settings.json");
		await fs.symlink(real, link);
		await writeOwned({
			file: link,
			format: "json",
			owned: ["hooks"],
			next: { hooks: { a: 1 } },
			backupRoot,
		});
		expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
		expect(await fs.readlink(link)).toBe(real);
		expect(JSON.parse(await read(real))).toEqual({ model: "opus", hooks: { a: 1 } });
	});

	it("follows a relative and a chained symlink", async () => {
		const real = path.join(root, "real", "s.json");
		await fs.mkdir(path.dirname(real), { recursive: true });
		await fs.writeFile(real, `{"a":1}\n`);
		const hop = path.join(root, "hop.json");
		await fs.symlink(path.join("real", "s.json"), hop);
		const link = path.join(dir, "settings.json");
		await fs.symlink(path.join("..", "hop.json"), link);
		await writeOwned({ file: link, format: "json", owned: ["a"], next: { a: 2 }, backupRoot });
		expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
		expect(JSON.parse(await read(real))).toEqual({ a: 2 });
	});

	it("creates the target of a dangling symlink", async () => {
		const real = path.join(root, "real", "s.json");
		await fs.mkdir(path.dirname(real), { recursive: true });
		const link = path.join(dir, "settings.json");
		await fs.symlink(real, link);
		await writeOwned({ file: link, format: "json", owned: ["a"], next: { a: 1 }, backupRoot });
		expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
		expect(JSON.parse(await read(real))).toEqual({ a: 1 });
	});

	it("preserves the file mode", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `{"a":1}\n`);
		await fs.chmod(file, 0o600);
		await writeOwned({ file, format: "json", owned: ["a"], next: { a: 2 }, backupRoot });
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
	});

	it("leaves no temp files behind, on success or failure", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `{"a":1}\n`);
		await writeOwned({ file, format: "json", owned: ["a"], next: { a: 2 }, backupRoot });
		await expect(
			writeOwned({ file, format: "json", owned: ["a"], next: {}, backupRoot, merge: () => "{" }),
		).rejects.toBeInstanceOf(WriteError);
		expect(await fs.readdir(dir)).toEqual(["settings.json"]);
	});

	it("refuses to write when the target is a directory", async () => {
		const file = path.join(dir, "settings.json");
		await fs.mkdir(file);
		await expect(
			writeOwned({ file, format: "json", owned: ["a"], next: { a: 1 }, backupRoot }),
		).rejects.toThrow();
	});
});

describe("review round 2", () => {
	const w = (file: string, format: "json" | "toml" | "markdown", owned: string[], next: unknown) =>
		writeOwned({ file, format, owned, next, backupRoot });
	const block = (id: string, body: string) =>
		`<!-- ai-sync:rule ${id} -->\n${body}\n<!-- /ai-sync:rule -->`;

	it("1: rejects a backup root in a harness dir next to a home-level target", async () => {
		const file = path.join(os.homedir(), ".claude.json");
		await fs.writeFile(file, `{"a":1}\n`);
		await expect(
			writeOwned({
				file,
				format: "json",
				owned: ["a"],
				next: { a: 2 },
				backupRoot: path.join(os.homedir(), ".claude", "backups"),
			}),
		).rejects.toBeInstanceOf(WriteError);
		expect(await read(file)).toBe(`{"a":1}\n`);
	});

	it("1: rejects a backup root in another harness dir and outside the state dir", async () => {
		const file = path.join(os.homedir(), ".claude", "settings.json");
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, `{"a":1}\n`);
		await expect(
			writeOwned({
				file,
				format: "json",
				owned: ["a"],
				next: { a: 2 },
				backupRoot: path.join(os.homedir(), ".codex", "backups"),
			}),
		).rejects.toBeInstanceOf(WriteError);
	});

	it("2: absent file with nothing to write creates nothing", async () => {
		for (const [name, format, owned] of [
			["c.toml", "toml", ["mcp_servers"]],
			["s.json", "json", ["permissions"]],
			["m.md", "markdown", ["r"]],
		] as const) {
			const file = path.join(dir, name);
			const next = format === "markdown" ? "" : {};
			const res = await w(file, format, [...owned], next);
			expect(res.changed).toBe(false);
			await expect(fs.stat(file)).rejects.toThrow();
		}
	});

	it("3: re-merges when the harness rewrites the file between read and rename", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `{"model":"opus"}\n`);
		let calls = 0;
		const res = await writeOwned(
			{ file, format: "json", owned: ["hooks"], next: { hooks: { a: 1 } }, backupRoot },
			{
				beforeCommit: async () => {
					if (calls++ === 0) await fs.writeFile(file, `{"model":"opus","theme":"dark"}\n`);
				},
			},
		);
		expect(JSON.parse(await read(file))).toEqual({ model: "opus", theme: "dark", hooks: { a: 1 } });
		expect(await read(res.backupPath as string)).toBe(`{"model":"opus","theme":"dark"}\n`);
	});

	it("3: throws WriteError when the file keeps changing and leaves the live file alone", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `{"n":0}\n`);
		let n = 0;
		await expect(
			writeOwned(
				{ file, format: "json", owned: ["hooks"], next: { hooks: {} }, backupRoot },
				{ beforeCommit: () => fs.writeFile(file, `{"n":${++n}}\n`) },
			),
		).rejects.toBeInstanceOf(WriteError);
		expect(await read(file)).toBe(`{"n":${n}}\n`);
		expect((await fs.readdir(dir)).sort()).toEqual(["settings.json"]);
	});

	it("4: ignores marker text inside fenced code blocks", async () => {
		const file = path.join(dir, "AGENTS.md");
		const fenced = "```md\n<!-- ai-sync:rule x -->\nexample\n```\n";
		const open = "~~~\n<!-- ai-sync:rule y -->\n~~~\n";
		await fs.writeFile(file, `${fenced}\n${open}\n${block("a", "old")}\n`);
		await w(file, "markdown", ["a"], block("a", "new"));
		expect(await read(file)).toBe(`${fenced}\n${open}\n${block("a", "new")}\n`);
	});

	it("4: a malformed non-owned marker does not block writing owned blocks", async () => {
		const file = path.join(dir, "AGENTS.md");
		const dup = `${block("z", "1")}\n\n${block("z", "2")}\n\n<!-- ai-sync:rule q -->\nnever closed\n`;
		await fs.writeFile(file, dup.replace("<!-- ai-sync:rule q -->\nnever closed\n", ""));
		await w(file, "markdown", ["a"], block("a", "new"));
		expect(await read(file)).toContain(block("a", "new"));
		expect(await read(file)).toContain(block("z", "2"));
	});

	it("4: a malformed owned marker still fails closed", async () => {
		const file = path.join(dir, "AGENTS.md");
		await fs.writeFile(file, "<!-- ai-sync:rule a -->\nnever closed\n");
		await expect(w(file, "markdown", ["a"], block("a", "new"))).rejects.toBeInstanceOf(WriteError);
	});

	it("5: CRLF files get CRLF owned blocks", async () => {
		const file = path.join(dir, "AGENTS.md");
		await fs.writeFile(file, "# t\r\n\r\nkeep\r\n");
		await w(file, "markdown", ["a"], block("a", "new"));
		const out = await read(file);
		expect(out.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
		expect(out).toBe(`# t\r\n\r\nkeep\r\n\r\n${block("a", "new").replace(/\n/g, "\r\n")}\r\n`);
	});

	it("6: a UTF-8 BOM json file is edited and keeps its BOM", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `\uFEFF{\n  "model": "opus"\n}\n`);
		await w(file, "json", ["hooks"], { hooks: { a: 1 } });
		const out = await read(file);
		expect(out.startsWith("\uFEFF{")).toBe(true);
		expect(JSON.parse(out.slice(1))).toEqual({ model: "opus", hooks: { a: 1 } });
	});

	it("7: toml replace and remove keep blank lines tidy and are idempotent", async () => {
		const file = path.join(dir, "config.toml");
		const text = `model = "x"\n\n[mcp_servers.a]\ncommand = "a"\n\n[tui]\ntheme = "d"\n\n[mcp_servers.b]\ncommand = "b"\n`;
		await fs.writeFile(file, text);
		await w(file, "toml", ["mcp_servers"], {});
		expect(await read(file)).toBe(`model = "x"\n\n[tui]\ntheme = "d"\n`);
		await fs.writeFile(file, text);
		await w(file, "toml", ["mcp_servers"], { mcp_servers: { n: { command: "n" } } });
		const once = await read(file);
		expect(once).not.toMatch(/\n\n\n/);
		expect(once.endsWith("\n\n")).toBe(false);
		const res = await w(file, "toml", ["mcp_servers"], { mcp_servers: { n: { command: "n" } } });
		expect(res.changed).toBe(false);
		expect(await read(file)).toBe(once);
	});

	it("7: toml CRLF without trailing newline keeps the unchanged last line intact", async () => {
		const file = path.join(dir, "config.toml");
		await fs.writeFile(file, `a = 1\r\nb = 2`);
		await w(file, "toml", ["c"], {});
		expect(await read(file)).toBe(`a = 1\r\nb = 2`);
		await fs.writeFile(file, `[x]\r\nk = 1\r\n\r\n[y]\r\nz = 1`);
		await w(file, "toml", ["x"], {});
		expect(await read(file)).toBe(`[y]\r\nz = 1`);
	});

	it("8: backups never collide and use unique names", async () => {
		const file = path.join(dir, "settings.json");
		await fs.writeFile(file, `{"a":0}\n`);
		const paths = new Set<string>();
		for (let i = 1; i <= 5; i++) {
			const r = await w(file, "json", ["a"], { a: i });
			paths.add(r.backupPath as string);
		}
		expect(paths.size).toBe(5);
	});

	it("9: applying the same write twice is idempotent across fixtures", async () => {
		const cases: [string, "json" | "toml" | "markdown", string[], unknown, string][] = [
			[
				"a.toml",
				"toml",
				["approval_policy"],
				{ approval_policy: "never" },
				`[tui]\ntheme = "dark"\n`,
			],
			[
				"b.toml",
				"toml",
				["approval_policy"],
				{ approval_policy: "never" },
				`# c\n\n[tui]\ntheme = "d"\n`,
			],
			[
				"c.toml",
				"toml",
				["model", "mcp_servers"],
				{ model: "x", mcp_servers: { a: { command: "a" } } },
				`[tui]\nt = 1\n\n[mcp_servers.old]\ncommand = "o"\n\n[z]\nq = 1\n`,
			],
			["d.toml", "toml", ["a"], { a: 1 }, `b = 1\n\n[t]\nx = 1`],
			["e.json", "json", ["hooks"], { hooks: { a: [1] } }, `{\n  "model": "x"\n}\n`],
			["f.md", "markdown", ["r"], block("r", "body"), `# title\n\ntext\n`],
			["g.md", "markdown", ["r"], block("r", "body"), `${block("r", "old")}\n\ntail\n`],
		];
		for (const [name, format, owned, next, text] of cases) {
			const file = path.join(dir, name);
			await fs.writeFile(file, text);
			await w(file, format, owned, next);
			const once = await read(file);
			const res = await w(file, format, owned, next);
			expect(res.changed, name).toBe(false);
			expect(await read(file), name).toBe(once);
		}
	});
});
