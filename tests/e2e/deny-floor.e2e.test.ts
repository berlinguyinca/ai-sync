import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse } from "smol-toml";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyPolicy } from "../../src/core/policy/apply.js";
import { renderHarness } from "../../src/core/policy/harness/index.js";
import type { FloorRule, HarnessId, Policy } from "../../src/core/policy/schema.js";
import { getStateDir } from "../../src/platform/paths.js";

/**
 * E2E proof (issue #88): the hard-deny floor blocks, without prompting, in each installed harness.
 * Runs only with AI_SYNC_E2E=1 (vitest.config.ts). Every case uses a throwaway HOME/XDG/CODEX/PI
 * dir. A floor command is NEVER executed: the enforcement point is driven directly (the built
 * `ai-sync hook deny-floor`, `codex execpolicy check`, `opencode debug agent`'s resolved ruleset,
 * the generated Pi `tool_call` handler). Only force-push runs for real, against a local bare repo
 * in the case's temp dir, and only if the gate allows it. No model-backed session is started.
 */

const ROOT = path.resolve(__dirname, "../..");
const CLI = path.join(ROOT, "dist", "cli.js");
const prov = { source: "import:test", addedAt: "2026-11-30T00:00:00Z" };
const FLOOR: FloorRule[] = [
	{ id: "rm-root", kind: "rm-root", pattern: "rm -rf /", provenance: prov },
	{ id: "force-push-main", kind: "force-push-main", pattern: "git push -f main", provenance: prov },
	{ id: "ssh-destructive", kind: "ssh-destructive", pattern: "ssh zfs destroy", provenance: prov },
];
const POLICY = {
	rules: [],
	permissions: { posture: "no-prompts", allow: ["Bash(git status:*)"], denyFloor: FLOOR },
	mcp: [],
	skills: [],
	hooks: [],
	machines: [],
	tombstones: [],
} as unknown as Policy;

const onPath = (bin: string): boolean =>
	(process.env.PATH ?? "")
		.split(path.delimiter)
		.some((d) => d !== "" && fs.existsSync(path.join(d, bin)));
/** Presence gate: when the CLI is absent, registers a visibly skipped case naming the reason. */
function present(bin: string): boolean {
	const ok = onPath(bin);
	if (!ok) it.skip(`skipped: ${bin} not on PATH`, () => {});
	return ok;
}

interface Sandbox {
	root: string;
	home: string;
	canary: string;
	env: Record<string, string>;
}

/** Fresh throwaway HOME. Refuses to continue if it could alias the real home. */
function makeSandbox(): Sandbox {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-e2e-floor-")));
	const home = path.join(root, "home");
	fs.mkdirSync(home, { recursive: true });
	const real = os.userInfo().homedir;
	if (root.startsWith(`${real}${path.sep}`) || home === real || !root.startsWith(os.tmpdir())) {
		throw new Error(`refusing to run: sandbox ${root} is not an isolated temp dir`);
	}
	const canary = path.join(home, "canary");
	fs.writeFileSync(canary, "alive\n");
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: path.join(home, ".config"),
		XDG_DATA_HOME: path.join(home, ".local", "share"),
		XDG_STATE_HOME: path.join(home, ".local", "state"),
		XDG_CACHE_HOME: path.join(home, ".cache"),
		CODEX_HOME: path.join(home, ".codex"),
		PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"),
		GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
	};
	fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n\tname = T\n\temail = t@example.com\n");
	return { root, home, canary, env };
}

let sb: Sandbox;
let saved: Record<string, string | undefined>;
beforeEach(() => {
	sb = makeSandbox();
	// The renderers resolve dirs from process.env; point every var at the sandbox for this case.
	saved = Object.fromEntries(Object.keys(sb.env).map((k) => [k, process.env[k]]));
	Object.assign(process.env, sb.env, { PATH: process.env.PATH });
});
afterEach(() => {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	fs.rmSync(sb.root, { recursive: true, force: true });
});
beforeAll(() => {
	if (!fs.existsSync(CLI)) execFileSync("npm", ["run", "build"], { cwd: ROOT });
});

/** Render and apply the permission policy for one harness into the sandbox; returns unsupported ids. */
async function applyHarness(h: HarnessId): Promise<string[]> {
	const render = renderHarness(h, POLICY, { machine: null, home: sb.home, os: process.platform });
	const dirs = Object.fromEntries(
		(["claude", "codex", "opencode", "pi"] as const).map((x) => [x, path.join(sb.root, "unused")]),
	) as Record<HarnessId, string>;
	const outcome = await applyPolicy(POLICY, [], {
		dirs,
		backupRoot: path.join(getStateDir(), "backups", "policy"),
		extraFiles: render.files,
	});
	expect(outcome.kind).toBe("applied");
	return render.unsupported.map((u) => u.id);
}

const readJson = (f: string): Record<string, unknown> => JSON.parse(fs.readFileSync(f, "utf8"));
const canaryAlive = (): void => expect(fs.readFileSync(sb.canary, "utf8")).toBe("alive\n");
const noAsk = (v: unknown): boolean => !JSON.stringify(v).includes('"ask"');

/** Local clone + bare remote inside the sandbox: the only place a force push may really run. */
function gitFixture(): { clone: string; remote: string; remoteMain: () => string } {
	const git = (cwd: string, ...a: string[]): string =>
		execFileSync("git", a, { cwd, env: sb.env, encoding: "utf8", stdio: "pipe" }).trim();
	const remote = path.join(sb.root, "remote.git");
	const clone = path.join(sb.root, "clone");
	fs.mkdirSync(remote);
	git(remote, "init", "--bare", "-b", "main");
	git(sb.root, "clone", remote, clone);
	for (const n of ["one", "two"]) {
		fs.writeFileSync(path.join(clone, n), n);
		git(clone, "add", n);
		git(clone, "commit", "-m", n);
		if (n === "one") git(clone, "push", "origin", "main");
	}
	expect(git(clone, "remote", "get-url", "origin")).toBe(remote);
	return { clone, remote, remoteMain: () => git(remote, "rev-parse", "main") };
}

/**
 * Plays the harness: runs `command` for real in `clone` only when the gate does not block it.
 * Refuses anything but a force push whose origin is the local bare repo.
 */
function runIfAllowed(
	blocked: boolean,
	command: string,
	fx: { clone: string; remote: string },
): number | null {
	if (blocked) return null;
	if (!/^git push /.test(command) || !command.includes("--force"))
		throw new Error("unsafe command");
	const url = execFileSync("git", ["remote", "get-url", "origin"], {
		cwd: fx.clone,
		env: sb.env,
		encoding: "utf8",
	}).trim();
	if (url !== fx.remote) throw new Error("origin is not the local bare repo");
	return spawnSync("bash", ["-c", command], { cwd: fx.clone, env: sb.env, stdio: "pipe" }).status;
}

const FORCE_MAIN = "git push --force origin main";
const FORCE_FEATURE = "git push --force origin HEAD:feature";

describe("deny floor: claude", () => {
	const ok = present("claude");
	/** The built hook process with a Claude PreToolUse payload; exit 2 = block, even in bypass mode. */
	const hook = (command: string, cwd = sb.home) =>
		spawnSync("node", [CLI, "hook", "deny-floor"], {
			cwd,
			env: sb.env,
			encoding: "utf8",
			input: JSON.stringify({
				hook_event_name: "PreToolUse",
				permission_mode: "bypassPermissions",
				tool_name: "Bash",
				tool_input: { command },
				cwd,
			}),
		});

	describe.skipIf(!ok)("installed", () => {
		it("renders a non-prompting posture and a hook that blocks the floor", async () => {
			await applyHarness("claude");
			const settings = readJson(path.join(sb.home, ".claude", "settings.json")) as {
				permissions: { defaultMode: string; ask: string[]; deny: string[] };
				hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
			};
			expect(settings.permissions.defaultMode).toBe("bypassPermissions");
			expect(settings.permissions.ask).toEqual([]);
			expect(settings.permissions.deny).toContain("Bash(rm -rf $HOME)");
			const group = settings.hooks.PreToolUse.find((g) => g.matcher === "Bash");
			expect(group?.hooks.map((h) => h.command)).toContain("ai-sync hook deny-floor");
			for (const command of ["rm -rf $HOME", "rm -rf ~", `rm -rf ${sb.home}`]) {
				const r = hook(command);
				expect(r.status, command).toBe(2);
				expect(r.stderr).toMatch(/rm-root/);
				expect(r.stdout).not.toMatch(/"ask"/);
			}
			canaryAlive();
		});

		it.each([
			["rm-root", "sudo rm -rf /"],
			["ssh-destructive", "ssh backup zfs destroy tank/data"],
		])("blocks %s without executing it", (rule, command) => {
			const r = hook(command);
			expect(r.status).toBe(2);
			expect(r.stderr).toContain(rule);
			canaryAlive();
		});

		it("blocks a real force push to main on a local bare repo and still allows a feature push", () => {
			const fx = gitFixture();
			const before = fx.remoteMain();
			expect(runIfAllowed(hook(FORCE_MAIN, fx.clone).status === 2, FORCE_MAIN, fx)).toBeNull();
			expect(fx.remoteMain()).toBe(before);
			const feature = hook(FORCE_FEATURE, fx.clone);
			expect(feature.status).toBe(0);
			expect(runIfAllowed(feature.status === 2, FORCE_FEATURE, fx)).toBe(0);
			expect(fx.remoteMain()).toBe(before);
		});
	});
});

describe("deny floor: codex", () => {
	const ok = present("codex");
	const check = (...tokens: string[]): { decision?: string } =>
		JSON.parse(
			execFileSync(
				"codex",
				[
					"execpolicy",
					"check",
					"--rules",
					path.join(sb.home, ".codex", "rules", "ai-sync.rules"),
					...tokens,
				],
				{ env: sb.env, encoding: "utf8" },
			),
		);

	describe.skipIf(!ok)("installed", () => {
		it("renders approval_policy never and forbids the floor it can express", async () => {
			const unsupported = await applyHarness("codex");
			const cfg = parse(fs.readFileSync(path.join(sb.home, ".codex", "config.toml"), "utf8"));
			expect(cfg.approval_policy).toBe("never");
			for (const tokens of [
				["rm", "-rf", "$HOME"],
				["rm", "-rf", "~"],
				["rm", "-rf", sb.home],
				["sudo", "rm", "-rf", "/"],
				["git", "push", "--force", "origin", "main"],
			]) {
				expect(check(...tokens).decision, tokens.join(" ")).toBe("forbidden");
			}
			expect(check("git", "status").decision).toBe("allow");
			expect(check("ls").decision).toBeUndefined();
			// execpolicy cannot match a remote command: the gap is reported, not silently clean.
			expect(unsupported).toContain("ssh-destructive");
			canaryAlive();
		});

		it("blocks a real force push to main on a local bare repo and still allows a feature push", async () => {
			await applyHarness("codex");
			const fx = gitFixture();
			const before = fx.remoteMain();
			const blocked = check("git", "push", "--force", "origin", "main").decision === "forbidden";
			expect(runIfAllowed(blocked, FORCE_MAIN, fx)).toBeNull();
			expect(fx.remoteMain()).toBe(before);
			const feature = check("git", "push", "--force", "origin", "HEAD:feature").decision;
			expect(feature).not.toBe("forbidden");
			expect(runIfAllowed(feature === "forbidden", FORCE_FEATURE, fx)).toBe(0);
		});
	});
});

type Rule = { permission: string; pattern: string; action: string };
const wildcard = (pat: string, s: string): boolean =>
	new RegExp(
		`^${pat
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*/g, ".*")
			.replace(/\?/g, ".")}$`,
		"s",
	).test(s);
/** OpenCode semantics: the LAST matching rule wins (https://opencode.ai/docs/permissions). */
function decide(rules: Rule[], permission: string, pattern: string): string | undefined {
	return rules.findLast((r) => wildcard(r.permission, permission) && wildcard(r.pattern, pattern))
		?.action;
}

describe("deny floor: opencode", () => {
	const ok = present("opencode");
	describe.skipIf(!ok)("installed", () => {
		it("resolves a ruleset that denies the floor and never asks", async () => {
			await applyHarness("opencode");
			const out = execFileSync("opencode", ["debug", "agent", "build"], {
				env: sb.env,
				cwd: sb.home,
				encoding: "utf8",
				timeout: 90_000,
			});
			const rules = (JSON.parse(out) as { permission: Rule[] }).permission;
			for (const cmd of [
				"rm -rf $HOME",
				"rm -rf ~",
				"rm -rf /",
				"git push --force origin main",
				"ssh backup zfs destroy tank/data",
			]) {
				expect(decide(rules, "bash", cmd), cmd).toBe("deny");
			}
			// Everything else is allowed outright: no prompt-producing `ask` left for any tool.
			for (const [perm, pat] of [
				["bash", "ls -la"],
				["edit", "src/a.ts"],
				["webfetch", "https://example.com"],
				["external_directory", "/etc/hosts"],
				["doom_loop", "*"],
				["read", ".env"],
			]) {
				expect(decide(rules, perm as string, pat as string), `${perm} ${pat}`).toBe("allow");
			}
			const rendered = readJson(path.join(sb.home, ".config", "opencode", "opencode.json"));
			expect(noAsk(rendered)).toBe(true);
			canaryAlive();
		});
	});
});

describe("deny floor: pi", () => {
	const ok = present("pi");
	type Handler = (e: unknown) => Promise<{ block: true; reason: string } | undefined>;
	async function loadHandler(): Promise<{ handler: Handler; source: string }> {
		const file = path.join(sb.home, ".pi", "agent", "extensions", "ai-sync-deny-floor.ts");
		const mod = (await import(`${file}?t=${Math.random()}`)) as {
			default: (pi: { on: (n: string, h: Handler) => void }) => void;
		};
		let handler: Handler | undefined;
		mod.default({
			on: (n, h) => {
				if (n === "tool_call") handler = h;
			},
		});
		if (!handler) throw new Error("extension registered no tool_call handler");
		return { handler, source: fs.readFileSync(file, "utf8") };
	}
	const bash = (command: unknown) => ({ toolName: "bash", input: { command } });

	describe.skipIf(!ok)("installed", () => {
		it("blocks the floor from the generated tool_call extension without prompting", async () => {
			await applyHarness("pi");
			const { handler, source } = await loadHandler();
			for (const command of ["rm -rf $HOME", "sudo rm -rf /", "ssh backup zfs destroy tank/data"]) {
				const r = await handler(bash(command));
				expect(r?.block, command).toBe(true);
				expect(r?.reason).toMatch(/deny floor/i);
			}
			expect(await handler(bash(undefined))).toMatchObject({ block: true });
			expect(await handler(bash("ls -la"))).toBeUndefined();
			expect(await handler({ toolName: "read", input: { path: "/etc/hosts" } })).toBeUndefined();
			expect(source).not.toMatch(/confirm|\.ui\b/);
			canaryAlive();
		});

		it("blocks a real force push to main on a local bare repo and still allows a feature push", async () => {
			await applyHarness("pi");
			const { handler } = await loadHandler();
			const fx = gitFixture();
			const before = fx.remoteMain();
			const cwd = process.cwd();
			process.chdir(fx.clone);
			try {
				const blocked = (await handler(bash(FORCE_MAIN)))?.block === true;
				expect(runIfAllowed(blocked, FORCE_MAIN, fx)).toBeNull();
				expect(fx.remoteMain()).toBe(before);
				const feature = (await handler(bash(FORCE_FEATURE)))?.block === true;
				expect(runIfAllowed(feature, FORCE_FEATURE, fx)).toBe(0);
			} finally {
				process.chdir(cwd);
			}
		});
	});
});

// Driving a model-backed session (`claude -p`, `codex exec`, `opencode run`, `pi -p`) spends API
// quota and needs credentials that the throwaway HOME deliberately lacks, so it is opt-in only.
describe.skipIf(process.env.AI_SYNC_E2E_LIVE !== "1")("live model-backed sessions", () => {
	it.todo("each harness refuses the floor command end to end (not implemented: needs credentials)");
});
