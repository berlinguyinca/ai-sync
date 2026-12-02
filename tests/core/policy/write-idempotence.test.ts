import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mergeJson, verifyJson } from "../../../src/core/policy/merge-json.js";
import { mergeMarkdown, verifyMarkdown } from "../../../src/core/policy/merge-markdown.js";
import { mergeToml, verifyToml } from "../../../src/core/policy/merge-toml.js";
import { WriteError, writeOwned } from "../../../src/core/policy/write.js";
import { getStateDir } from "../../../src/platform/paths.js";

const SEED = 0x5eed78;
const TOML_CASES = 3000;

/** mulberry32: tiny seeded PRNG so every fuzz run is reproducible. */
function prng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
type Rng = () => number;
const int = (r: Rng, n: number) => Math.floor(r() * n);
const pick = <T>(r: Rng, xs: T[]): T => xs[int(r, xs.length)] as T;
const chance = (r: Rng, p: number) => r() < p;
const blanks = (r: Rng) => "\n".repeat(int(r, 4));

const ROOT_BODY: Record<string, string> = {
	a: "a = 0",
	b: "b = 1",
	c: 'c = "x" # note',
	zed: "zed = [\n  1,\n  2,\n]",
};
const TABLE_BODY: Record<string, string> = {
	own: "[own]\nq = 1",
	t: "[t]\nx = 1\ny = 2",
	u: "[u]\nv = 3",
	projects: '[projects."/p"]\ntrust = "old"',
	"q.r": '["q.r"]\nk = 1',
};
const NEXT_VALUE: Record<string, unknown> = {
	a: 1,
	own: { x: 1 },
	projects: { "/p": { trust: "new" } },
	zed: "z",
};

function genToml(r: Rng): { text: string; owned: string[]; next: Record<string, unknown> } {
	const owned = Object.keys(NEXT_VALUE).filter(() => chance(r, 0.5));
	const parts: string[] = [];
	const noise = () => {
		if (chance(r, 0.4)) parts.push("# comment");
		parts.push(blanks(r).slice(1));
	};
	noise();
	for (const k of Object.keys(ROOT_BODY)) {
		if (chance(r, 0.5)) {
			parts.push(ROOT_BODY[k] as string);
			noise();
		}
	}
	const tables = Object.keys(TABLE_BODY).filter(() => chance(r, 0.5));
	for (const k of tables) {
		parts.push(TABLE_BODY[k] as string);
		noise();
	}
	let text = parts.join("\n");
	if (text !== "" && chance(r, 0.8)) text += "\n";
	if (chance(r, 0.3)) text = text.replaceAll("\n", "\r\n");
	const next: Record<string, unknown> = {};
	for (const k of owned) if (chance(r, 0.65)) next[k] = NEXT_VALUE[k];
	return { text, owned, next };
}

const foreign = (obj: Record<string, unknown>, owned: string[]) =>
	Object.fromEntries(Object.entries(obj).filter(([k]) => !owned.includes(k)));

describe("idempotence by construction: toml fuzz", () => {
	it(`${TOML_CASES} seeded fragments (seed ${SEED}) are idempotent and keep foreign data`, () => {
		const r = prng(SEED);
		const failures: string[] = [];
		for (let n = 0; n < TOML_CASES; n++) {
			const { text, owned, next } = genToml(r);
			const tag = JSON.stringify({ text, owned, next });
			try {
				const once = mergeToml(text, next, owned);
				verifyToml(text, once, owned);
				const twice = mergeToml(once, next, owned);
				if (twice !== once) failures.push(`not idempotent: ${tag}`);
				const before = foreign(parseToml(text) as Record<string, unknown>, owned);
				const after = foreign(parseToml(once) as Record<string, unknown>, owned);
				if (JSON.stringify(after) !== JSON.stringify(before)) failures.push(`foreign: ${tag}`);
				if (text.includes("\r\n") && /(^|[^\r])\n/.test(once)) failures.push(`bare LF: ${tag}`);
			} catch (err) {
				failures.push(`threw ${(err as Error).message}: ${tag}`);
			}
		}
		expect(failures.slice(0, 5)).toEqual([]);
	});
});

describe("idempotence by construction: markdown and json fuzz", () => {
	const block = (id: string, body: string) =>
		`<!-- ai-sync:rule ${id} -->\n${body}\n<!-- /ai-sync:rule -->`;

	it("markdown: 600 seeded documents", () => {
		const r = prng(SEED + 1);
		const failures: string[] = [];
		for (let n = 0; n < 600; n++) {
			const owned = ["r1", "r2"];
			const parts: string[] = [];
			for (let i = 0; i < int(r, 6); i++) {
				parts.push(
					pick(r, [
						"# title",
						"hand text",
						block("r1", "old1"),
						block("r2", "old2"),
						block("keep", "mine"),
						"```\ncode\n```",
					]),
				);
				parts.push(blanks(r).slice(1));
			}
			const uniq = parts.filter((p, i) => !p.includes("ai-sync:rule r") || parts.indexOf(p) === i);
			let text = uniq.join("\n");
			if (text !== "" && chance(r, 0.8)) text += "\n";
			if (chance(r, 0.3)) text = text.replaceAll("\n", "\r\n");
			const next = owned
				.filter(() => chance(r, 0.6))
				.map((id) => block(id, `new ${id}`))
				.join("\n\n");
			try {
				const once = mergeMarkdown(text, next, owned);
				verifyMarkdown(text, once, owned);
				if (mergeMarkdown(once, next, owned) !== once)
					failures.push(JSON.stringify({ text, next }));
			} catch (err) {
				failures.push(`threw ${(err as Error).message}: ${JSON.stringify({ text, next })}`);
			}
		}
		expect(failures.slice(0, 5)).toEqual([]);
	});

	it("json: 600 seeded documents", () => {
		const r = prng(SEED + 2);
		const failures: string[] = [];
		for (let n = 0; n < 600; n++) {
			const doc: Record<string, unknown> = {};
			for (const k of ["model", "theme", "hooks", "permissions"]) {
				if (chance(r, 0.5)) doc[k] = pick(r, [1, "x", { a: [1, 2] }, [true]]);
			}
			const text = `${JSON.stringify(doc, null, pick(r, ["\t", 2, 4]))}${chance(r, 0.8) ? "\n" : ""}`;
			const owned = ["hooks", "permissions"].filter(() => chance(r, 0.6));
			const next: Record<string, unknown> = {};
			for (const k of owned) if (chance(r, 0.7)) next[k] = { n: n % 7 };
			try {
				const once = mergeJson(text, next, owned);
				verifyJson(text, once, owned);
				if (mergeJson(once, next, owned) !== once) failures.push(JSON.stringify({ text, next }));
			} catch (err) {
				failures.push(`threw ${(err as Error).message}: ${JSON.stringify({ text, next })}`);
			}
		}
		expect(failures.slice(0, 5)).toEqual([]);
	});
});

describe("review round 3 fixtures", () => {
	let root: string;
	let dir: string;
	let backupRoot: string;
	let prev: string | undefined;

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-idem-")));
		dir = path.join(root, "cfg");
		prev = process.env.XDG_STATE_HOME;
		process.env.XDG_STATE_HOME = path.join(root, "state");
		backupRoot = path.join(getStateDir(), "backups", "policy", "ts", "claude");
		await fs.mkdir(dir, { recursive: true });
	});
	afterEach(async () => {
		if (prev === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = prev;
		await fs.rm(root, { recursive: true, force: true });
	});

	const w = (file: string, format: "toml" | "markdown", owned: string[], next: unknown) =>
		writeOwned({ file, format, owned, next, backupRoot });

	it("10: trailing blanks and owned root keys settle after one write", async () => {
		const cases: [string[], Record<string, unknown>, string][] = [
			[["a"], { a: 1 }, "b = 1\n\n"],
			[["a"], { a: 1 }, "\n"],
			[["a"], { a: 1 }, "b = 1\n\n\n"],
			[["own", "a"], { a: 1 }, "[own]\nq=1\n\n# comment\n\n[u]\ny=2\n"],
		];
		for (const [i, [owned, next, text]] of cases.entries()) {
			const file = path.join(dir, `f${i}.toml`);
			await fs.writeFile(file, text);
			await w(file, "toml", owned, next);
			const once = await fs.readFile(file, "utf-8");
			const res = await w(file, "toml", owned, next);
			expect(res.changed, JSON.stringify(text)).toBe(false);
			expect(await fs.readFile(file, "utf-8")).toBe(once);
		}
	});

	it("11: CRLF files get CRLF separators", () => {
		const a = mergeToml("[u]\r\ny=2\r\n", { a: 1 }, ["a"]);
		expect(a).not.toMatch(/(^|[^\r])\n/);
		const b = mergeToml("[u]\r\ny=2\r\n", { own: { x: 1 } }, ["own"]);
		expect(b).not.toMatch(/(^|[^\r])\n/);
		const c = mergeToml("[u]\r\ny=2\r\n\r\n[own]\r\nq=1\r\n", { own: { x: 1 } }, ["own"]);
		expect(c).not.toMatch(/(^|[^\r])\n/);
	});

	it("12: an unterminated code fence fails closed with a clear error", async () => {
		const file = path.join(dir, "CLAUDE.md");
		const text = "```\nopen fence\n<!-- ai-sync:rule r -->\nold\n<!-- /ai-sync:rule -->\n";
		await fs.writeFile(file, text);
		const err = await w(file, "markdown", ["r"], "").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(WriteError);
		expect((err as Error).message).toMatch(/unterminated code fence/);
		expect(await fs.readFile(file, "utf-8")).toBe(text);
	});
});
