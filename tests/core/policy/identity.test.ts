import { describe, expect, it } from "vitest";
import { identify, isTombstoned, tombstone } from "../../../src/core/policy/identity.js";
import { Tombstone } from "../../../src/core/policy/schema.js";

const MARKED = "<!-- BEGIN autospec-turbo -->\nUse autospec.\n<!-- END autospec-turbo -->\n";
const RULE_MARKED = "<!-- ai-sync:rule my-rule -->\nBe terse.\n<!-- /ai-sync:rule -->";

describe("identify", () => {
	it("identifies the same marked block twice with equal ids and hashes", () => {
		const a = identify(MARKED);
		const b = identify(MARKED);
		expect(a).toEqual(b);
		expect(a.via).toBe("marker");
		expect(a.id).toBe("autospec-turbo");
	});

	it("keeps the marker id when the block body is edited", () => {
		const edited = MARKED.replace("Use autospec.", "Use autospec carefully.");
		const a = identify(MARKED);
		const b = identify(edited);
		expect(b.id).toBe(a.id);
		expect(b.contentHash).not.toBe(a.contentHash);
	});

	it("recognises ai-sync:rule markers", () => {
		const r = identify(RULE_MARKED);
		expect(r.via).toBe("marker");
		expect(r.id).toBe("my-rule");
	});

	it("excludes marker lines from the content hash", () => {
		expect(identify(RULE_MARKED).contentHash).toBe(identify("Be terse.").contentHash);
	});

	it("falls back to the heading slug", () => {
		const h = identify("## autospec + turbo integration\n\nThis machine has both.\n");
		expect(h.via).toBe("heading");
		expect(h.id).toMatch(/^autospec-turbo-integration-[0-9a-f]{8}$/);
		expect(identify("## autospec + turbo integration\n\nThis machine has both.\n").id).toBe(h.id);
	});

	it("gives different headings different ids", () => {
		const a = identify("## Alpha beta\nx");
		const b = identify("## Alpha gamma\nx");
		expect(a.id).not.toBe(b.id);
	});

	it("does not collide on long headings sharing a prefix", () => {
		const prefix = "A very long heading that goes on and on and on forever and ever";
		const a = identify(`## ${prefix} one\nx`);
		const b = identify(`## ${prefix} two\nx`);
		expect(a.id).not.toBe(b.id);
	});

	it("does not collide on marker ids differing only by case", () => {
		const a = identify("<!-- BEGIN Foo -->\nx\n<!-- END Foo -->");
		const b = identify("<!-- BEGIN foo -->\nx\n<!-- END foo -->");
		expect(a.id).not.toBe(b.id);
	});

	it("uses a hash id for unmarked, heading-less blocks", () => {
		const a = identify("Plain text one.");
		const b = identify("Plain text two.");
		expect(a.via).toBe("hash");
		expect(a.id).not.toBe(b.id);
		expect(identify("Plain text one.").id).toBe(a.id);
	});

	it("falls back to hash when a heading has no usable slug", () => {
		const r = identify("## !!!\nbody");
		expect(r.via).toBe("hash");
		expect(r.id).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
	});

	it("ignores headings and markers inside code fences", () => {
		const fenced = "```\n## not a heading\n```\ntext";
		expect(identify(fenced).via).toBe("hash");
	});

	it("produces ids and hashes accepted by the Tombstone schema", () => {
		for (const block of [MARKED, "## Hello World\nx", "plain", "## !!!\nx"]) {
			const i = identify(block);
			const t = tombstone(i, "host-a");
			expect(Tombstone.safeParse(t).success).toBe(true);
		}
	});

	it("hash is stable across whitespace and line-ending differences", () => {
		const a = identify("## T\r\nline one  \r\n\r\n\r\nline two\r\n");
		const b = identify("## T\nline one\n\nline two");
		expect(a.contentHash).toBe(b.contentHash);
		expect(a.id).toBe(b.id);
	});

	it("hash differs on real content changes", () => {
		expect(identify("## T\nline one").contentHash).not.toBe(identify("## T\nline two").contentHash);
	});

	it("rejects a marker id that is not a valid item id by hashing instead", () => {
		const r = identify("<!-- BEGIN weird id! -->\nx\n<!-- END weird id! -->");
		expect(r.id).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
	});
});

describe("tombstones", () => {
	it("builds a tombstone with machine and ISO timestamp", () => {
		const t = tombstone(identify(MARKED), "host-a", new Date("2026-12-02T00:00:00Z"));
		expect(t.machine).toBe("host-a");
		expect(t.deletedAt).toBe("2026-12-02T00:00:00.000Z");
		expect(Tombstone.parse(t)).toEqual(t);
	});

	it("defaults deletedAt to now", () => {
		const t = tombstone(identify(MARKED), "host-a");
		expect(Number.isNaN(Date.parse(t.deletedAt))).toBe(false);
	});

	it("suppresses a block matching id and hash", () => {
		const t = tombstone(identify(MARKED), "host-a");
		expect(isTombstoned(identify(MARKED), [t])).toBe(true);
	});

	it("suppresses a re-appended block despite whitespace noise", () => {
		const t = tombstone(identify(MARKED), "host-a");
		expect(isTombstoned(identify(`${MARKED}\n\n`.replace(/\n/g, "\r\n")), [t])).toBe(true);
	});

	it("does not suppress the same id with changed content", () => {
		const t = tombstone(identify(MARKED), "host-a");
		const edited = identify(MARKED.replace("Use autospec.", "Use autospec differently."));
		expect(edited.id).toBe(t.id);
		expect(isTombstoned(edited, [t])).toBe(false);
	});

	it("does not suppress a different id with the same content hash", () => {
		const t = tombstone(identify("<!-- BEGIN a -->\nx\n<!-- END a -->"), "m");
		expect(isTombstoned(identify("<!-- BEGIN b -->\nx\n<!-- END b -->"), [t])).toBe(false);
	});

	it("returns false for an empty tombstone list", () => {
		expect(isTombstoned(identify(MARKED), [])).toBe(false);
	});
});

describe("round-2 identity rules", () => {
	const distinct = (pairs: Array<[string, string]>): void => {
		for (const [a, b] of pairs) expect(identify(`${a}\nx`).id).not.toBe(identify(`${b}\nx`).id);
	};

	it("gives look-alike headings distinct ids", () => {
		distinct([
			["## C#", "## C++"],
			["## C++", "## C"],
			["## C#", "## C"],
			["## Größe", "## Grüße"],
			["## Node.js", "## Node JS"],
			["# Setup", "## Setup"],
			["## Foo Bar", "## foo-bar"],
		]);
	});

	it("keeps C# but strips a spaced closing run", () => {
		expect(identify("## C#\nx").id).toMatch(/^c-/);
		expect(identify("## Title ##\nx").id).toBe(identify("## Title\nx").id);
		expect(identify("## Title ##\nx").id).toMatch(/^title-/);
	});

	it("separates heading and marker namespaces", () => {
		expect(identify("## Foo\nx").id).not.toBe(identify("<!-- BEGIN foo -->\nx").id);
	});

	it("ignores an ai-sync:rule marker with an invalid id", () => {
		expect(identify("<!-- ai-sync:rule Bad_ID -->\nx").via).toBe("hash");
	});

	it("ignores a marker inside a fence", () => {
		expect(identify("```\n<!-- BEGIN foo -->\n```\nx").via).toBe("hash");
	});

	it("keeps an END line that does not pair with the opener", () => {
		const paired = identify("<!-- BEGIN a -->\nx\n<!-- END a -->");
		const unpaired = identify("<!-- BEGIN a -->\nx\n<!-- END b -->");
		expect(unpaired.id).toBe(paired.id);
		expect(unpaired.contentHash).not.toBe(paired.contentHash);
		expect(identify("<!-- ai-sync:rule a -->\nx\n<!-- END a -->").contentHash).not.toBe(
			identify("x").contentHash,
		);
	});

	it("treats the rest of an unclosed fence as fenced", () => {
		const r = identify("```\n## Heading\n<!-- BEGIN foo -->\n");
		expect(r.via).toBe("hash");
	});

	it("tombstone throws on invalid input", () => {
		const good = identify("plain");
		expect(() => tombstone(good, "")).toThrow();
		expect(() => tombstone({ id: good.id, contentHash: "xyz" }, "m")).toThrow();
	});
});

describe("issue #452: marker and heading scans run in linear time", () => {
	const ws = " ".repeat(100_000);
	const shapes: Array<[string, string]> = [
		["BEGIN marker with trailing spaces", `<!-- BEGIN a${ws}x`],
		["BEGIN marker of spaces", `<!-- BEGIN ${ws}x`],
		["heading with trailing spaces", `# a${ws}x`],
		["heading of spaces", `# ${ws}x`],
		["heading with hash runs", `# ${" #".repeat(50_000)}x`],
	];
	for (const [name, block] of shapes) {
		it(`identifies a ${name} in under 1s`, () => {
			const t0 = performance.now();
			identify(block);
			expect(performance.now() - t0).toBeLessThan(1000);
		});
	}
});

describe("issue #455: heading ids ignore closing hashes like the pre-#452 regex", () => {
	const OLD = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
	it("`# a #` and `# a` share an id", () => {
		expect(identify("# a #").id).toBe(identify("# a").id);
	});
	it("`## C ##` and `## C` share an id", () => {
		expect(identify("## C ##").id).toBe(identify("## C").id);
	});
	const table = [
		"# Setup",
		"## Setup ##",
		"### C# ###",
		"# a b c #",
		"#   spaced   title   #  ",
		"# x",
		"#### a # b",
		"# C++",
		"## a ## b ##",
	];
	for (const line of table) {
		it(`matches the old capture for ${JSON.stringify(line)}`, () => {
			const m = OLD.exec(line);
			const raw = (m?.[2] ?? "").trim();
			const expected = identify(`${m?.[1]} ${raw}`).id;
			expect(identify(line).id).toBe(expected);
		});
	}
});
