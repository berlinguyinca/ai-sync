import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hooksFor, importHooks } from "../../../src/core/policy/hooks.js";
import {
	HookDef,
	type HookDef as HookDefT,
	MachineFile,
	type MachineFile as MachineFileT,
	Policy,
} from "../../../src/core/policy/schema.js";
import { createSyncFixture, type SyncFixture } from "../../helpers/git-fixture.js";

const NOW = new Date("2026-12-01T00:00:00Z");
let fx: SyncFixture;

beforeEach(async () => {
	fx = await createSyncFixture();
});
afterEach(async () => {
	await fx.cleanup();
});

async function writeSettings(settings: unknown): Promise<void> {
	const dir = path.join(fx.home, ".claude");
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(
		path.join(dir, "settings.json"),
		typeof settings === "string" ? settings : JSON.stringify(settings),
	);
}

const cmd = (command: string) => ({ type: "command", command });

function fiveHooks(home: string) {
	return {
		hooks: {
			SessionStart: [{ hooks: [cmd(`node ${home}/.claude/hooks/start-memory.js`)] }],
			PreToolUse: [{ matcher: "Bash", hooks: [cmd(`${home}/.claude/hooks/gate.sh --strict`)] }],
			PostToolUse: [
				{ matcher: "Edit|Write", hooks: [{ type: "http", url: "http://127.0.0.1:7878/hook" }] },
			],
			Stop: [{ hooks: [cmd(`bash ${home}/.claude/hooks/handoff.sh`)] }],
			UserPromptSubmit: [{ hooks: [cmd("budi-prompt")] }],
		},
	};
}

describe("importHooks", () => {
	it("maps five Claude hook entries to five HookDefs that parse against the schema", async () => {
		await writeSettings(fiveHooks(fx.home));
		const { hooks, unmapped } = await importHooks(fx.home, { now: NOW });
		expect(unmapped).toEqual([]);
		expect(hooks).toHaveLength(5);
		expect(hooks.map((h) => h.event).sort()).toEqual(
			["post_tool", "pre_tool", "session_start", "stop", "user_prompt"].sort(),
		);
		for (const h of hooks) expect(() => HookDef.parse(h)).not.toThrow();
		const gate = hooks.find((h) => h.event === "pre_tool");
		expect(gate?.matcher).toBe("Bash");
		expect(gate?.provenance).toEqual({ source: "import:claude", addedAt: NOW.toISOString() });
		expect(gate?.id).toMatch(/^gate\.sh-[0-9a-f]{8}$/);
	});

	it("rewrites the fixture home path to {{HOME}}", async () => {
		await writeSettings(fiveHooks(fx.home));
		const { hooks } = await importHooks(fx.home, { now: NOW });
		for (const h of hooks) expect(h.command).not.toContain(fx.home);
		expect(hooks.find((h) => h.event === "session_start")?.command).toBe(
			"node {{HOME}}/.claude/hooks/start-memory.js",
		);
	});

	it("derives ids that do not depend on the home directory", async () => {
		await writeSettings(fiveHooks(fx.home));
		const a = await importHooks(fx.home, { now: NOW });
		const other = await createSyncFixture();
		try {
			await fs.mkdir(path.join(other.home, ".claude"), { recursive: true });
			await fs.writeFile(
				path.join(other.home, ".claude", "settings.json"),
				JSON.stringify(fiveHooks(other.home)),
			);
			const b = await importHooks(other.home, { now: NOW });
			expect(b.hooks.map((h) => h.id)).toEqual(a.hooks.map((h) => h.id));
		} finally {
			await other.cleanup();
		}
	});

	it("turns an HTTP hook into a command requiring service:herdr-<port>", async () => {
		await writeSettings(fiveHooks(fx.home));
		const { hooks } = await importHooks(fx.home, { now: NOW });
		const http = hooks.find((h) => h.event === "post_tool");
		expect(http?.command).toContain("http://127.0.0.1:7878/hook");
		expect(http?.requires).toEqual(["service:herdr-7878"]);
		expect(hooks.filter((h) => h.requires !== undefined)).toHaveLength(1);
	});

	it("infers the service requirement from a command that calls a loopback port", async () => {
		await writeSettings({
			hooks: { Stop: [{ hooks: [cmd("curl -s http://localhost:7878/stop")] }] },
		});
		const { hooks } = await importHooks(fx.home, { now: NOW });
		expect(hooks[0]?.requires).toEqual(["service:herdr-7878"]);
	});

	it("excludes ai-sync's own deny-floor hook", async () => {
		await writeSettings({
			hooks: {
				PreToolUse: [
					{ matcher: "Bash", hooks: [cmd("ai-sync hook deny-floor")] },
					{ hooks: [{ ...cmd("echo marked"), _aiSync: "deny-floor" }] },
					{ hooks: [cmd("mine.sh")] },
				],
			},
		});
		const { hooks, unmapped } = await importHooks(fx.home, { now: NOW });
		expect(hooks.map((h) => h.command)).toEqual(["mine.sh"]);
		expect(unmapped).toEqual([]);
	});

	it("collapses identical entries and keeps different matchers distinct", async () => {
		await writeSettings({
			hooks: {
				PreToolUse: [
					{ matcher: "Bash", hooks: [cmd("a.sh"), cmd("a.sh")] },
					{ matcher: "Edit", hooks: [cmd("a.sh")] },
				],
			},
		});
		const { hooks } = await importHooks(fx.home, { now: NOW });
		expect(hooks).toHaveLength(2);
		expect(new Set(hooks.map((h) => h.id)).size).toBe(2);
	});

	it("skips interpreter and flag tokens when naming the id", async () => {
		await writeSettings({
			hooks: {
				Stop: [
					{ hooks: [cmd("node --no-warnings /x/My Hook!.js")] },
					{ hooks: [cmd("bash")] },
					{ hooks: [cmd("###")] },
				],
			},
		});
		const { hooks } = await importHooks(fx.home, { now: NOW });
		const ids = hooks.map((h) => h.id);
		expect(ids[0]).toMatch(/^my-[0-9a-f]{8}$/);
		expect(ids[1]).toMatch(/^bash-[0-9a-f]{8}$/);
		expect(ids[2]).toMatch(/^hook-[0-9a-f]{8}$/);
	});

	it("reports unmapped events, hook types and malformed entries", async () => {
		await writeSettings({
			hooks: {
				SubagentStop: [{ hooks: [cmd("x.sh")] }],
				Stop: [
					{ hooks: [{ type: "prompt", prompt: "hi" }, cmd("ok.sh"), { type: "command" }] },
					"junk",
					{ hooks: "nope" },
				],
				PreToolUse: "bad",
			},
		});
		const { hooks, unmapped } = await importHooks(fx.home, { now: NOW });
		expect(hooks.map((h) => h.command)).toEqual(["ok.sh"]);
		expect(unmapped.sort()).toEqual(
			[
				"PreToolUse: not a list",
				"Stop[0]: unsupported hook type prompt",
				"Stop[0]: command hook without command",
				"Stop[1]: not an object",
				"Stop[2]: hooks is not a list",
				"SubagentStop: unsupported event",
			].sort(),
		);
	});

	it("reports an http hook without a url", async () => {
		await writeSettings({ hooks: { Stop: [{ hooks: [{ type: "http" }] }] } });
		const r = await importHooks(fx.home, { now: NOW });
		expect(r.hooks).toEqual([]);
		expect(r.unmapped).toEqual(["Stop[0]: http hook without url"]);
	});

	it("returns nothing when settings.json is missing or has no hooks", async () => {
		expect(await importHooks(fx.home)).toEqual({ hooks: [], unmapped: [] });
		await writeSettings({ model: "x" });
		expect(await importHooks(fx.home)).toEqual({ hooks: [], unmapped: [] });
	});

	it("reports unparseable settings.json and non-object hooks", async () => {
		await writeSettings("{ nope");
		const bad = await importHooks(fx.home);
		expect(bad.hooks).toEqual([]);
		expect(bad.unmapped).toHaveLength(1);
		expect(bad.unmapped[0]).toMatch(/^settings\.json: /);
		await writeSettings({ hooks: [1] });
		expect((await importHooks(fx.home)).unmapped).toEqual(["hooks: not an object"]);
		await writeSettings("[]");
		expect((await importHooks(fx.home)).unmapped).toEqual(["settings.json: not an object"]);
	});

	it("defaults provenance time to now", async () => {
		await writeSettings({ hooks: { Stop: [{ hooks: [cmd("a.sh")] }] } });
		const { hooks } = await importHooks(fx.home);
		expect(Number.isNaN(Date.parse(hooks[0]?.provenance.addedAt ?? ""))).toBe(false);
	});
});

describe("hooksFor", () => {
	const mk = (id: string, requires?: string[]): HookDefT =>
		HookDef.parse({
			id,
			provenance: { source: "import:claude", addedAt: NOW.toISOString() },
			event: "stop",
			command: "x",
			...(requires ? { requires } : {}),
		});
	const machine = (extra: Partial<MachineFileT> = {}): MachineFileT =>
		MachineFile.parse({ hostname: "box", ...extra });
	const policy = (hooks: HookDefT[], machines: MachineFileT[] = []) =>
		Policy.parse({
			rules: [],
			permissions: { posture: "no-prompts" },
			mcp: [],
			skills: [],
			hooks,
			machines,
			tombstones: [],
		});

	it("includes a service hook only when the machine provides the service", async () => {
		await writeSettings(fiveHooks(fx.home));
		const { hooks } = await importHooks(fx.home, { now: NOW });
		const p = policy(hooks);
		expect(hooksFor(p, machine({ provides: ["service:herdr-7878"] }))).toHaveLength(5);
		expect(hooksFor(p, machine())).toHaveLength(4);
		expect(hooksFor(p, machine({ provides: ["service:other"] }))).toHaveLength(4);
	});

	it("keeps only ungated hooks when there is no machine file", () => {
		const p = policy([mk("a"), mk("b", ["service:herdr-7878"])]);
		expect(hooksFor(p, null).map((h) => h.id)).toEqual(["a"]);
	});

	it("requires every listed service, not just one", () => {
		const p = policy([mk("a", ["service:x", "service:y"])]);
		expect(hooksFor(p, machine({ provides: ["service:x"] }))).toEqual([]);
		expect(hooksFor(p, machine({ provides: ["service:x", "service:y"] }))).toHaveLength(1);
	});

	it("honours an explicit per-machine disable but not an absent entry", () => {
		const p = policy([mk("a"), mk("b")]);
		expect(hooksFor(p, machine({ hooks: { a: false, b: true } })).map((h) => h.id)).toEqual(["b"]);
	});
});
