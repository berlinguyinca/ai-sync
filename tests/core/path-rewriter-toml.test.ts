import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import {
	expandPathsForLocal,
	PathRewriteError,
	rewritePathsForRepo,
} from "../../src/core/path-rewriter.js";

const HOME = "/Users/alice";

const CONFIG = `# top comment mentioning /Users/alice stays put
model = "gpt-5"   # trailing comment
notify = ["/Users/alice/bin/notify.sh", 'literal']

[mcp_servers.fs]
command = "/Users/alice/.local/bin/mcp-fs"
args = [
  "--root", "/Users/alice/work",  # inline comment
  '/Users/alice/lit',
]
env = { HOME_DIR = "/Users/alice" }

["/Users/alice/key"]
"/Users/alice/quoted-key" = 1
plain = '''
multi /Users/alice/line
'''
`;

describe("TOML path rewriting", () => {
	it("replaces the home path with {{HOME}} in values only", () => {
		const out = rewritePathsForRepo(CONFIG, HOME, "config.toml");
		expect(out).toContain('command = "{{HOME}}/.local/bin/mcp-fs"');
		expect(out).toContain("'{{HOME}}/lit'");
		expect(out).toContain('"{{HOME}}/bin/notify.sh"');
		expect(out).toContain('HOME_DIR = "{{HOME}}"');
		expect(out).toContain("multi {{HOME}}/line");
		// comments untouched; quoted keys and headers are rewritten too
		expect(out).toContain("# top comment mentioning /Users/alice stays put");
		expect(out).toContain('["{{HOME}}/key"]');
		expect(out).toContain('"{{HOME}}/quoted-key" = 1');
		expect(out).toContain("# inline comment");
	});

	it("round-trips byte-for-byte including comments", () => {
		const repo = rewritePathsForRepo(CONFIG, HOME, "config.toml");
		expect(expandPathsForLocal(repo, HOME, "config.toml")).toBe(CONFIG);
	});

	it("round-trips through real files in a temp dir", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toml-rw-"));
		try {
			const file = path.join(dir, "config.toml");
			fs.writeFileSync(file, CONFIG);
			const repoForm = rewritePathsForRepo(fs.readFileSync(file, "utf-8"), HOME, "config.toml");
			fs.writeFileSync(file, repoForm);
			const back = expandPathsForLocal(fs.readFileSync(file, "utf-8"), "/home/bob", "config.toml");
			const parsed = parse(back) as { mcp_servers: { fs: { command: string } } };
			expect(parsed.mcp_servers.fs.command).toBe("/home/bob/.local/bin/mcp-fs");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("handles escaped quotes and a Windows-style home in basic strings", () => {
		const win = "C:\\Users\\alice";
		const src = 'a = "C:\\\\Users\\\\alice\\\\x \\" q"\n';
		const repo = rewritePathsForRepo(src, win, "config.toml");
		expect(repo).toBe('a = "{{HOME}}\\\\x \\" q"\n');
		expect(expandPathsForLocal(repo, win, "config.toml")).toBe(src);
	});

	it("leaves content without a file name on the JSON path", () => {
		const out = rewritePathsForRepo('{"a":"/Users/alice/x"}\n', HOME);
		expect(out).toContain("{{HOME}}/x");
	});

	it("throws PathRewriteError when the result does not parse", () => {
		const src = "a = '{{HOME}}/x'\n";
		expect(() => expandPathsForLocal(src, "/ho'me", "config.toml")).toThrow(PathRewriteError);
	});

	it("falls back to plain replacement when the input does not parse", () => {
		const out = rewritePathsForRepo("a = = /Users/alice\n", HOME, "config.toml");
		expect(out).toBe("a = = {{HOME}}\n");
		expect(expandPathsForLocal(out, HOME, "config.toml")).toBe("a = = /Users/alice\n");
	});

	it("handles multi-line basic strings, dotted quoted keys and array-of-tables headers", () => {
		const src = [
			'a."/Users/alice".b = 1',
			'[[array.of."/Users/alice/t"]]',
			'v = """',
			'line /Users/alice/x \\" ""q',
			'"""',
			"",
		].join("\n");
		const out = rewritePathsForRepo(src, HOME, "config.toml");
		expect(out).toContain('a."{{HOME}}".b = 1');
		expect(out).toContain('[[array.of."{{HOME}}/t"]]');
		expect(out).toContain("line {{HOME}}/x");
		expect(expandPathsForLocal(out, HOME, "config.toml")).toBe(src);
	});

	it("rewrites Codex project trust headers in both directions", () => {
		const local = '[projects."/Users/alice/code/app"]\ntrust_level = "trusted"\n';
		const repo = '[projects."{{HOME}}/code/app"]\ntrust_level = "trusted"\n';
		expect(rewritePathsForRepo(local, HOME, "config.toml")).toBe(repo);
		expect(expandPathsForLocal(repo, HOME, "config.toml")).toBe(local);
	});

	it("does not interpret $ patterns in the home dir on the fallback path", () => {
		const out = expandPathsForLocal("a = = {{HOME}}\n", "/h/$&x", "fallback-$.toml");
		expect(out).toBe("a = = /h/$&x\n");
	});
});
