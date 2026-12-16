import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderClaudePermissions } from "../../../../src/core/policy/harness/claude.js";
import {
	CLAUDE_EVENT,
	claudeHooksMerge,
	renderClaudeHooks,
} from "../../../../src/core/policy/harness/hooks-claude.js";
import { HARNESS_RENDERERS, renderHarness } from "../../../../src/core/policy/harness/index.js";
import { EVENT_MAP, importHooks } from "../../../../src/core/policy/hooks.js";
import type { HookDef, MachineFile, Policy } from "../../../../src/core/policy/schema.js";
import { planOwned, WriteError, writeOwned } from "../../../../src/core/policy/write.js";
import { getStateDir } from "../../../../src/platform/paths.js";
import { createSyncFixture, type SyncFixture } from "../../../helpers/git-fixture.js";

const prov = { source: "import:test", addedAt: "2026-11-30T00:00:00Z" };
const hook = (over: Partial<HookDef> & Pick<HookDef, "id">): HookDef =>
	({
		provenance: prov,
		event: "pre_tool",
		command: "echo hi",
		harnesses: ["all"],
		...over,
	}) as HookDef;

function policy(hooks: HookDef[]): Policy {
	return {
		rules: [],
		permissions: { posture: "no-prompts", allow: [], denyFloor: [] },
		mcp: [],
		skills: [],
		hooks,
		machines: [],
		tombstones: [],
	} as unknown as Policy;
}

const ctx = (home: string, machine: MachineFile | null = null) => ({
	machine,
	home,
	os: "linux" as NodeJS.Platform,
});

let fx: SyncFixture;
let backupRoot: string;
let settings: string;
let prevXdg: string | undefined;
beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["claude"] });
	prevXdg = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = path.join(fx.home, "state");
	backupRoot = path.join(getStateDir(), "backups", "policy", "t");
	settings = path.join(fx.home, ".claude", "settings.json");
	await fs.mkdir(path.dirname(settings), { recursive: true });
});
afterEach(async () => {
	if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = prevXdg;
	await fx.cleanup();
});

const readSettings = async (): Promise<Record<string, any>> =>
	JSON.parse(await fs.readFile(settings, "utf8"));

async function apply(r: ReturnType<typeof renderClaudeHooks>): Promise<void> {
	for (const { path: file, ...rest } of r.files) await writeOwned({ ...rest, file, backupRoot });
}

const USER_GROUP = { matcher: "Edit", hooks: [{ type: "command", command: "/opt/plugin/fmt" }] };

describe("renderClaudeHooks", () => {
	it("maps events verbatim from the importer table", () => {
		expect(CLAUDE_EVENT).toEqual({
			session_start: "SessionStart",
			pre_tool: "PreToolUse",
			post_tool: "PostToolUse",
			stop: "Stop",
			user_prompt: "UserPromptSubmit",
		});
	});

	it("is the exact inverse of the importer's EVENT_MAP", () => {
		const inverse = Object.fromEntries(Object.entries(EVENT_MAP).map(([k, v]) => [v, k]));
		expect(Object.fromEntries(Object.entries(CLAUDE_EVENT).map(([k, v]) => [k, v]))).toEqual(
			Object.fromEntries(Object.entries(inverse).map(([k, v]) => [k, v])),
		);
	});

	it("is registered for claude", () => {
		expect(HARNESS_RENDERERS.claude).toContain(renderClaudeHooks);
	});

	it("renders marked groups with {{HOME}} replaced as plain text and honors gating", () => {
		const hooks = [
			hook({ id: "a", command: "{{HOME}}/bin/a --x", matcher: "Bash" }),
			hook({ id: "b", event: "stop", command: "echo $& done" }),
			hook({ id: "off", command: "x" }),
			hook({ id: "needs", command: "y", requires: ["service:herdr-7878"] }),
			hook({ id: "pi-only", command: "z", harnesses: ["pi"] }),
		];
		const machine = { hostname: "m", variables: {}, hooks: { off: false }, harnesses: undefined };
		const r = renderClaudeHooks(policy(hooks), ctx("/h/$&x", machine as unknown as MachineFile));
		expect(r.files[0]?.next).toEqual({
			hooks: {
				PreToolUse: [
					{
						matcher: "Bash",
						hooks: [{ type: "command", command: "/h/$&x/bin/a --x", _aiSync: "hook:a" }],
					},
				],
				Stop: [{ hooks: [{ type: "command", command: "echo $& done", _aiSync: "hook:b" }] }],
			},
		});
	});

	it("keeps unmarked hooks and the deny-floor entry, in either renderer order", async () => {
		await fs.writeFile(
			settings,
			JSON.stringify({
				theme: "dark",
				hooks: { PreToolUse: [USER_GROUP], Notification: [USER_GROUP] },
			}),
		);
		const p = policy([hook({ id: "a", command: "echo a" })]);
		const c = ctx(fx.home);
		const perm = renderClaudePermissions(p, c);
		const hk = renderClaudeHooks(p, c);

		await apply(perm);
		await apply(hk);
		const forward = await readSettings();
		const pre = (await readSettings()).hooks.PreToolUse as Array<{ hooks: Array<any> }>;
		expect(pre[0]).toEqual(USER_GROUP);
		expect(pre.at(-1)?.hooks[0]._aiSync).toBe("deny-floor");
		expect(pre.some((g) => g.hooks[0]._aiSync === "hook:a")).toBe(true);
		expect((await readSettings()).hooks.Notification).toEqual([USER_GROUP]);
		expect((await readSettings()).theme).toBe("dark");

		// Reverse order from the same starting file converges on the same content.
		await fs.writeFile(
			settings,
			JSON.stringify({
				theme: "dark",
				hooks: { PreToolUse: [USER_GROUP], Notification: [USER_GROUP] },
			}),
		);
		await apply(hk);
		await apply(perm);
		expect(await readSettings()).toEqual(forward);

		// Idempotent in both orders: nothing left to change.
		for (const r of [perm, hk]) {
			for (const { path: file, ...rest } of r.files) {
				expect((await planOwned({ ...rest, file })).changed).toBe(false);
			}
		}
	});

	it("renderHarness output applies cleanly and removes stale marked hooks", async () => {
		const c = ctx(fx.home);
		await apply(
			renderClaudeHooks(policy([hook({ id: "a" }), hook({ id: "b", event: "stop" })]), c),
		);
		let s = await readSettings();
		expect(s.hooks.Stop).toHaveLength(1);
		await fs.writeFile(
			settings,
			JSON.stringify({
				hooks: {
					...s.hooks,
					PostToolUse: [USER_GROUP],
					Stop: [{ hooks: [{ type: "command", command: "keep" }, ...s.hooks.Stop[0].hooks] }],
				},
			}),
		);
		await apply(renderClaudeHooks(policy([hook({ id: "a" })]), c));
		s = await readSettings();
		expect(s.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "keep" }] }]);
		expect(s.hooks.PostToolUse).toEqual([USER_GROUP]);
		const all = renderHarness("claude", policy([]), c);
		expect(all.files.map((f) => f.path)).toContain(settings);
	});

	it("drops events it emptied, and does not create hooks when there is nothing", async () => {
		const c = ctx(fx.home);
		await apply(renderClaudeHooks(policy([]), c));
		await expect(fs.stat(settings)).rejects.toThrow();
		await fs.writeFile(settings, '{"theme":"dark"}\n');
		await apply(renderClaudeHooks(policy([]), c));
		expect(await fs.readFile(settings, "utf8")).toBe('{"theme":"dark"}\n');
		await apply(renderClaudeHooks(policy([hook({ id: "a" })]), c));
		await apply(renderClaudeHooks(policy([]), c));
		expect((await readSettings()).hooks).toEqual({});
	});

	it("backs up settings.json before modifying it", async () => {
		await fs.writeFile(settings, '{"theme":"dark"}\n');
		const r = renderClaudeHooks(policy([hook({ id: "a" })]), ctx(fx.home));
		const f = r.files[0];
		if (!f) throw new Error("no file");
		const { path: file, ...rest } = f;
		const res = await writeOwned({ ...rest, file, backupRoot });
		expect(res.changed).toBe(true);
		expect(await fs.readFile(res.backupPath ?? "", "utf8")).toBe('{"theme":"dark"}\n');
	});

	it.each([
		["hooks is a list", '{"hooks":[]}'],
		["event is not an array", '{"hooks":{"PreToolUse":{}}}'],
		["malformed json", "{nope"],
	])("throws WriteError and leaves the file alone when %s", async (_n, body) => {
		await fs.writeFile(settings, body);
		const r = renderClaudeHooks(policy([hook({ id: "a" })]), ctx(fx.home));
		const f = r.files[0];
		if (!f) throw new Error("no file");
		const { path: file, ...rest } = f;
		await expect(writeOwned({ ...rest, file, backupRoot })).rejects.toBeInstanceOf(WriteError);
		expect(await fs.readFile(settings, "utf8")).toBe(body);
	});

	it("rejects a malformed next", () => {
		expect(() => claudeHooksMerge(null, "x")).toThrow(WriteError);
		expect(() => claudeHooksMerge(null, { hooks: { Stop: {} } })).toThrow(WriteError);
	});

	it("keeps non-object groups and round-trips through importHooks without duplicating", async () => {
		await fs.writeFile(settings, JSON.stringify({ hooks: { Stop: ["weird", USER_GROUP] } }));
		const c = ctx(fx.home);
		await apply(
			renderClaudeHooks(policy([hook({ id: "a", event: "stop", command: "{{HOME}}/x" })]), c),
		);
		expect((await readSettings()).hooks.Stop[0]).toBe("weird");
		const imported = await importHooks(fx.home);
		// Marked hooks are ours and are never re-imported; the unmarked plugin hook is.
		expect(imported.hooks.map((h) => h.command)).toEqual(["/opt/plugin/fmt"]);
	});
});
