import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadPolicy, PolicyLoadError } from "../../../src/core/policy/load.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const PROV = "provenance: { source: 'import:claude', addedAt: '2026-11-30T00:00:00Z' }";

let fx: SyncFixture;
let repo: string;

async function put(rel: string, content: string): Promise<void> {
	const file = path.join(repo, "policy", rel);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
}

function rule(id: string, body: string): string {
	return `---\nid: ${id}\nharnesses: [all]\n${PROV}\n---\n${body}\n`;
}

async function loadError(host = "box"): Promise<PolicyLoadError> {
	try {
		await loadPolicy(repo, host);
	} catch (err) {
		expect(err).toBeInstanceOf(PolicyLoadError);
		return err as PolicyLoadError;
	}
	throw new Error("expected PolicyLoadError");
}

beforeEach(async () => {
	fx = await createSyncFixture();
	repo = fx.repoDir;
});
afterEach(async () => {
	await fx.cleanup();
});

describe("loadPolicy", () => {
	it("returns absent when policy/ is missing", async () => {
		expect(await loadPolicy(repo, "box")).toEqual({ kind: "absent" });
	});

	it("loads an empty policy/ dir with defaults", async () => {
		await fs.mkdir(path.join(repo, "policy"));
		const r = await loadPolicy(repo, "box");
		expect(r.kind).toBe("loaded");
		if (r.kind !== "loaded") return;
		expect(r.policy.rules).toEqual([]);
		expect(r.policy.permissions.posture).toBe("no-prompts");
		expect(r.machine).toBeNull();
	});

	it("loads rules in filename order", async () => {
		await put("rules/50-b.md", rule("b", "second"));
		await put("rules/10-a.md", rule("a", "first"));
		await put("rules/notes.txt", "ignored");
		const r = await loadPolicy(repo, "box");
		if (r.kind !== "loaded") throw new Error("absent");
		expect(r.policy.rules.map((x) => x.frontmatter.id)).toEqual(["a", "b"]);
		expect(r.policy.rules[0]?.body.trim()).toBe("first");
	});

	it("loads all file kinds and the machine file", async () => {
		await put("permissions.yaml", "posture: no-prompts\nallow: ['Bash(ls:*)']\n");
		await put(
			"mcp.yaml",
			`servers:\n  - id: srv\n    ${PROV}\n    transport: stdio\n    command: node\n    env: [TOKEN]\n`,
		);
		await put(
			"skills.yaml",
			`sources:\n  - id: sk\n    ${PROV}\n    kind: git\n    location: https://example.com/x.git\n    harnesses: [all]\n`,
		);
		await put(
			"hooks.yaml",
			`hooks:\n  - id: h\n    ${PROV}\n    event: stop\n    command: echo hi\n`,
		);
		await put(
			"tombstones.yaml",
			`tombstones:\n  - id: gone\n    contentHash: ${"a".repeat(64)}\n    deletedAt: '2026-11-30T00:00:00Z'\n    machine: m\n`,
		);
		await put("machines/box.yaml", "hostname: box\nvariables: { A: b }\n");
		await put("machines/other.yaml", "hostname: other\n");
		const r = await loadPolicy(repo, "box");
		if (r.kind !== "loaded") throw new Error("absent");
		expect(r.policy.mcp[0]?.id).toBe("srv");
		expect(r.policy.skills[0]?.id).toBe("sk");
		expect(r.policy.hooks[0]?.id).toBe("h");
		expect(r.policy.tombstones[0]?.id).toBe("gone");
		expect(r.policy.permissions.allow).toEqual(["Bash(ls:*)"]);
		expect(r.machine?.hostname).toBe("box");
		expect(r.policy.machines.map((m) => m.hostname)).toEqual(["box"]);
	});

	it("throws PolicyLoadError naming hooks.yaml for a malformed hooks file", async () => {
		await put("hooks.yaml", "hooks:\n  - id: h\n    event: nope\n    command: x\n");
		const e = await loadError();
		expect(e.issues[0]?.file.endsWith("hooks.yaml")).toBe(true);
		expect(e.issues.length).toBeGreaterThan(0);
		expect(e.issues.some((i) => i.path.includes("event"))).toBe(true);
	});

	it("reports invalid YAML syntax with the file", async () => {
		await put("mcp.yaml", "servers: [unclosed\n");
		const e = await loadError();
		expect(e.issues).toHaveLength(1);
		expect(e.issues[0]?.file.endsWith("mcp.yaml")).toBe(true);
	});

	it("collects issues across files with no partial result", async () => {
		await put("rules/10-a.md", "no frontmatter here\n");
		await put("permissions.yaml", "posture: prompts\n");
		await put("machines/box.yaml", "hostname: wrong host!\n");
		const e = await loadError();
		const files = e.issues.map((i) => path.basename(i.file));
		expect(files).toContain("10-a.md");
		expect(files).toContain("permissions.yaml");
		expect(files).toContain("box.yaml");
		expect(e.message).toContain("10-a.md");
	});

	it("rejects a rule with bad frontmatter fields", async () => {
		await put("rules/10-a.md", "---\nid: A B\nharnesses: [all]\n---\nbody\n");
		const e = await loadError();
		expect(e.issues[0]?.file.endsWith("10-a.md")).toBe(true);
		expect(e.issues[0]?.path).toContain("id");
	});

	it("rejects duplicate ids across rules", async () => {
		await put("rules/10-a.md", rule("dup", "x"));
		await put("rules/20-b.md", rule("dup", "y"));
		const e = await loadError();
		expect(e.issues.some((i) => i.message.includes("duplicate"))).toBe(true);
	});

	it("rejects a hostname that could traverse paths", async () => {
		await fs.mkdir(path.join(repo, "policy"));
		await fs.writeFile(path.join(repo, "secret.yaml"), "hostname: x\n");
		const e = await loadError("../../secret");
		expect(e.issues[0]?.path).toBe("hostname");
	});

	it("rejects a machine file whose hostname differs from its filename", async () => {
		await put("machines/box.yaml", "hostname: other\n");
		const e = await loadError();
		expect(e.issues[0]?.file.endsWith("box.yaml")).toBe(true);
	});

	it("defaults the hostname to os.hostname()", async () => {
		await fs.mkdir(path.join(repo, "policy"));
		const r = await loadPolicy(repo);
		expect(r.kind).toBe("loaded");
	});
});
