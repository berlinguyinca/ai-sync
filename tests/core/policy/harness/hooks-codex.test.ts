import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodexEnvironment } from "../../../../src/core/environment.js";
import { CODEX_EVENT, renderCodexHooks } from "../../../../src/core/policy/harness/hooks-codex.js";
import { HARNESS_RENDERERS } from "../../../../src/core/policy/harness/index.js";
import { EVENT_MAP } from "../../../../src/core/policy/hooks.js";
import type { HookDef, MachineFile, Policy } from "../../../../src/core/policy/schema.js";
import { WriteError, writeOwned } from "../../../../src/core/policy/write.js";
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

const policy = (hooks: HookDef[]): Policy =>
	({
		rules: [],
		permissions: { posture: "no-prompts", allow: [], denyFloor: [] },
		mcp: [],
		skills: [],
		hooks,
		machines: [],
		tombstones: [],
	}) as unknown as Policy;

const ctx = (home: string, machine: MachineFile | null = null) => ({
	machine,
	home,
	os: "linux" as NodeJS.Platform,
});

let fx: SyncFixture;
let backupRoot: string;
let hooksFile: string;
let prev: Record<string, string | undefined>;
beforeEach(async () => {
	fx = await createSyncFixture({ envs: ["codex"] });
	prev = { XDG_STATE_HOME: process.env.XDG_STATE_HOME, CODEX_HOME: process.env.CODEX_HOME };
	process.env.XDG_STATE_HOME = path.join(fx.home, "state");
	process.env.CODEX_HOME = path.join(fx.home, ".codex");
	backupRoot = path.join(getStateDir(), "backups", "policy", "t");
	hooksFile = path.join(process.env.CODEX_HOME, "hooks.json");
	await fs.mkdir(path.dirname(hooksFile), { recursive: true });
});
afterEach(async () => {
	for (const [k, v] of Object.entries(prev)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	await fx.cleanup();
});

const read = async (): Promise<Record<string, any>> =>
	JSON.parse(await fs.readFile(hooksFile, "utf8"));
async function apply(r: ReturnType<typeof renderCodexHooks>): Promise<void> {
	for (const { path: file, ...rest } of r.files) await writeOwned({ ...rest, file, backupRoot });
}
const USER = {
	matcher: "Edit",
	hooks: [{ type: "command", command: "/opt/user/fmt", timeout: 10 }],
};

describe("renderCodexHooks", () => {
	it("maps every policy event (codex-cli 0.177.4 hook events, verified via hooks/list)", () => {
		expect(CODEX_EVENT).toEqual({
			session_start: "SessionStart",
			pre_tool: "PreToolUse",
			post_tool: "PostToolUse",
			stop: "Stop",
			user_prompt: "UserPromptSubmit",
		});
		for (const event of Object.values(EVENT_MAP)) expect(CODEX_EVENT[event]).toBeDefined();
	});

	it("is registered for codex", () => {
		expect(HARNESS_RENDERERS.codex).toContain(renderCodexHooks);
	});

	it("renders marked groups, replaces {{HOME}} verbatim, honors gating, emits only policy commands", () => {
		const hooks = [
			hook({ id: "a", command: "{{HOME}}/bin/a --x", matcher: "Bash" }),
			hook({ id: "b", event: "stop", command: "echo $& done" }),
			hook({ id: "off", command: "x" }),
			hook({ id: "needs", command: "y", requires: ["service:herdr-7878"] }),
			hook({ id: "pi-only", command: "z", harnesses: ["pi"] }),
			hook({ id: "cx", command: "w", harnesses: ["codex"] }),
		];
		const machine = {
			hostname: "m",
			variables: {},
			hooks: { off: false },
		} as unknown as MachineFile;
		const r = renderCodexHooks(policy(hooks), ctx("/h/$&x", machine));
		expect(r.unsupported).toEqual([]);
		expect(r.files).toHaveLength(1);
		expect(r.files[0]?.path).toBe(path.join(process.env.CODEX_HOME as string, "hooks.json"));
		expect(r.files[0]?.next).toEqual({
			hooks: {
				PreToolUse: [
					{
						matcher: "Bash",
						hooks: [{ type: "command", command: "/h/$&x/bin/a --x", _aiSync: "hook:a" }],
					},
					{ hooks: [{ type: "command", command: "w", _aiSync: "hook:cx" }] },
				],
				Stop: [{ hooks: [{ type: "command", command: "echo $& done", _aiSync: "hook:b" }] }],
			},
		});
	});

	it("reports an event with no codex mapping as unsupported with a reason", () => {
		const bad = hook({ id: "weird", event: "teardown" as unknown as HookDef["event"] });
		const r = renderCodexHooks(policy([bad, hook({ id: "ok" })]), ctx(fx.home));
		expect(r.unsupported).toEqual([
			{ harness: "codex", id: "weird", reason: expect.stringContaining("teardown") },
		]);
		expect(JSON.stringify(r.files[0]?.next)).toContain("hook:ok");
		expect(JSON.stringify(r.files[0]?.next)).not.toContain("weird");
	});

	it("keeps unmarked user hooks and top-level keys; strips removed policy hooks", async () => {
		await fs.writeFile(
			hooksFile,
			JSON.stringify({ extra: 1, hooks: { PreToolUse: [USER], Notification: [USER] } }),
		);
		await apply(
			renderCodexHooks(policy([hook({ id: "a" }), hook({ id: "b", event: "stop" })]), ctx(fx.home)),
		);
		let doc = await read();
		expect(doc.extra).toBe(1);
		expect(doc.hooks.PreToolUse[0]).toEqual(USER);
		expect(doc.hooks.Notification).toEqual([USER]);
		expect(JSON.stringify(doc.hooks.PreToolUse)).toContain("hook:a");
		expect(JSON.stringify(doc.hooks.Stop)).toContain("hook:b");

		await apply(renderCodexHooks(policy([hook({ id: "a" })]), ctx(fx.home)));
		doc = await read();
		expect(doc.hooks.Stop).toBeUndefined();
		expect(JSON.stringify(doc)).not.toContain("hook:b");
		expect(doc.hooks.PreToolUse[0]).toEqual(USER);

		await apply(renderCodexHooks(policy([]), ctx(fx.home)));
		doc = await read();
		expect(doc.hooks.PreToolUse).toEqual([USER]);
		expect(JSON.stringify(doc)).not.toContain("_aiSync");
	});

	it("preserves a user hook that shares a group with ours", async () => {
		await fs.writeFile(
			hooksFile,
			JSON.stringify({
				hooks: {
					Stop: [
						{
							hooks: [
								{ type: "command", command: "mine", _aiSync: "hook:gone" },
								{ type: "command", command: "theirs" },
							],
						},
					],
				},
			}),
		);
		await apply(renderCodexHooks(policy([]), ctx(fx.home)));
		expect((await read()).hooks.Stop).toEqual([
			{ hooks: [{ type: "command", command: "theirs" }] },
		]);
	});

	it("is idempotent and creates the file when missing", async () => {
		const r = renderCodexHooks(policy([hook({ id: "a" })]), ctx(fx.home));
		await apply(r);
		const first = await fs.readFile(hooksFile, "utf8");
		await apply(r);
		expect(await fs.readFile(hooksFile, "utf8")).toBe(first);
	});

	it("writes nothing for an empty policy with no existing file", async () => {
		await apply(renderCodexHooks(policy([]), ctx(fx.home)));
		await expect(fs.readFile(hooksFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("refuses to overwrite a malformed hooks.json", async () => {
		await fs.writeFile(hooksFile, "{not json");
		await expect(
			apply(renderCodexHooks(policy([hook({ id: "a" })]), ctx(fx.home))),
		).rejects.toBeInstanceOf(WriteError);
		expect(await fs.readFile(hooksFile, "utf8")).toBe("{not json");
	});
});

describe("CodexEnvironment hooks.json", () => {
	it("syncs and path-rewrites hooks.json", () => {
		const env = new CodexEnvironment();
		expect(env.getSyncTargets()).toContain("hooks.json");
		expect(env.getPathRewriteTargets()).toContain("hooks.json");
	});
});
