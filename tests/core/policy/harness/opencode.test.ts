import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	openCodePermissionsMerge,
	renderOpenCodePermissions,
	toOpenCodeBashDeny,
} from "../../../../src/core/policy/harness/opencode.js";
import type { FloorRule, Policy } from "../../../../src/core/policy/schema.js";
import { writeOwned } from "../../../../src/core/policy/write.js";
import { getStateDir } from "../../../../src/platform/paths.js";
import { createSyncFixture, type SyncFixture } from "../../../helpers/git-fixture.js";

const prov = { source: "import:test", addedAt: "2026-11-30T00:00:00Z" };
const FLOOR: FloorRule[] = [
	{ id: "rm-root", kind: "rm-root", pattern: "rm -rf /", provenance: prov },
	{ id: "fp", kind: "force-push-main", pattern: "git push --force main", provenance: prov },
	{ id: "ssh", kind: "ssh-destructive", pattern: "ssh zfs destroy", provenance: prov },
];

function policy(): Policy {
	return {
		rules: [],
		permissions: { posture: "no-prompts", allow: [], denyFloor: FLOOR },
		mcp: [],
		skills: [],
		hooks: [],
		machines: [],
		tombstones: [],
	} as unknown as Policy;
}

const ctx = (home: string) => ({ machine: null, home, os: "linux" as NodeJS.Platform });

let fx: SyncFixture;
let prevXdg: string | undefined;
let prevCfg: string | undefined;
beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["opencode"] });
	prevXdg = process.env.XDG_STATE_HOME;
	prevCfg = process.env.XDG_CONFIG_HOME;
	process.env.XDG_CONFIG_HOME = path.join(fx.home, ".config");
	process.env.XDG_STATE_HOME = path.join(fx.home, "state");
});
afterEach(async () => {
	if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = prevXdg;
	if (prevCfg === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = prevCfg;
	await fx.cleanup();
});

type Next = { permission: { edit: string; webfetch: string; bash: Record<string, string> } };

describe("renderOpenCodePermissions", () => {
	it("targets opencode.json, owns permission and agent, no unsupported", () => {
		const r = renderOpenCodePermissions(policy(), ctx(fx.home));
		const f = r.files[0];
		expect(r.unsupported).toEqual([]);
		expect(f?.path).toBe(path.join(fx.home, ".config", "opencode", "opencode.json"));
		expect(f?.format).toBe("json");
		expect(f?.owned).toEqual(["permission", "agent"]);
		expect(f?.merge).toBe(openCodePermissionsMerge);
	});

	it("honours XDG_CONFIG_HOME like the importer", () => {
		const prev = process.env.XDG_CONFIG_HOME;
		process.env.XDG_CONFIG_HOME = path.join(fx.home, "xdg");
		try {
			const f = renderOpenCodePermissions(policy(), ctx(fx.home)).files[0];
			expect(f?.path).toBe(path.join(fx.home, "xdg", "opencode", "opencode.json"));
		} finally {
			if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = prev;
		}
	});

	it("allows everything and puts deny entries AFTER the catch-all (last match wins)", () => {
		const next = renderOpenCodePermissions(policy(), ctx(fx.home)).files[0]?.next as Next;
		expect(Object.keys(next.permission)[0]).toBe("*");
		expect((next.permission as Record<string, unknown>)["*"]).toBe("allow");
		expect(next.permission.edit).toBe("allow");
		expect(next.permission.webfetch).toBe("allow");
		const keys = Object.keys(next.permission.bash);
		expect(keys[0]).toBe("*");
		expect(next.permission.bash["*"]).toBe("allow");
		expect(next.permission.bash["rm -rf /"]).toBe("deny");
		expect(next.permission.bash["rm -rf $HOME"]).toBe("deny");
		expect(next.permission.bash["git push --force origin main*"]).toBe("deny");
		expect(next.permission.bash["ssh *zfs destroy*"]).toBe("deny");
		expect(Object.values(next.permission.bash).filter((v) => v === "deny").length).toBe(
			keys.length - 1,
		);
		expect(JSON.stringify(next.permission)).not.toContain('"ask"');
	});

	it("does not deny ordinary recursive deletes", () => {
		const bash = (renderOpenCodePermissions(policy(), ctx(fx.home)).files[0]?.next as Next)
			.permission.bash;
		expect(Object.keys(bash).some((k) => k.startsWith("rm") && k.includes("/*"))).toBe(false);
	});

	it("maps every floor kind to patterns", () => {
		for (const rule of FLOOR) expect(toOpenCodeBashDeny(rule).length).toBeGreaterThan(0);
	});
});

describe("writeOwned with the OpenCode render", () => {
	const file = () =>
		path.join(
			process.env.XDG_CONFIG_HOME || path.join(fx.home, ".config"),
			"opencode",
			"opencode.json",
		);
	async function apply(): Promise<void> {
		const f = renderOpenCodePermissions(policy(), ctx(fx.home)).files[0];
		if (f === undefined) throw new Error("no file");
		await writeOwned({
			file: f.path,
			format: f.format,
			owned: f.owned,
			next: f.next,
			backupRoot: path.join(getStateDir(), "backups", "policy", "ts", "opencode"),
			merge: f.merge,
		});
	}

	it("preserves provider, rewrites ask everywhere incl. agent overrides", async () => {
		await fs.mkdir(path.dirname(file()), { recursive: true });
		await fs.writeFile(
			file(),
			JSON.stringify({
				provider: { anthropic: { options: { apiKey: "x" } } },
				permission: { bash: { "git push*": "ask" }, edit: "ask" },
				agent: {
					build: { model: "m", permission: { edit: "ask", bash: "ask" } },
					plain: { model: "n" },
				},
			}),
		);
		await apply();
		const out = JSON.parse(await fs.readFile(file(), "utf8"));
		expect(out.provider).toEqual({ anthropic: { options: { apiKey: "x" } } });
		expect(JSON.stringify(out.permission)).not.toContain('"ask"');
		expect(out.permission.bash["rm -rf /"]).toBe("deny");
		expect(out.agent.build.model).toBe("m");
		expect(JSON.stringify(out.agent.build.permission)).not.toContain('"ask"');
		expect(out.agent.build.permission.bash["rm -rf /"]).toBe("deny");
		expect(out.agent.plain).toEqual({ model: "n" });
	});

	it("replaces string-valued permissions and keeps catch-all first on disk", async () => {
		await fs.mkdir(path.dirname(file()), { recursive: true });
		await fs.writeFile(
			file(),
			JSON.stringify({ permission: "ask", agent: { a: { permission: "ask" } } }),
		);
		await apply();
		const text = await fs.readFile(file(), "utf8");
		expect(text).not.toContain('"ask"');
		const bash = JSON.parse(text).permission.bash;
		expect(Object.keys(bash)[0]).toBe("*");
		expect(Object.keys(bash).at(-1)).not.toBe("*");
	});

	it("creates the file when absent and is idempotent", async () => {
		await apply();
		const first = await fs.readFile(file(), "utf8");
		expect(JSON.parse(first).permission.bash["*"]).toBe("allow");
		expect(JSON.parse(first).agent).toBeUndefined();
		await apply();
		expect(await fs.readFile(file(), "utf8")).toBe(first);
	});
});

describe("openCodePermissionsMerge", () => {
	const next = renderOpenCodePermissions(policy(), ctx("/h")).files[0]?.next;

	it("rejects non-object agent and non-object next", () => {
		expect(() => openCodePermissionsMerge(`{"agent":[]}`, next)).toThrow();
		expect(() => openCodePermissionsMerge(null, "x")).toThrow();
	});

	it("leaves non-object agent entries untouched", () => {
		const out = JSON.parse(openCodePermissionsMerge(`{"agent":{"a":"weird"}}`, next));
		expect(out.agent.a).toBe("weird");
	});
});
