import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type FloorHit,
	matchDenyFloor,
	resolveAllow,
} from "../../../src/core/policy/permissions.js";
import type { FloorRule, Permissions } from "../../../src/core/policy/schema.js";
import { AT_LIMIT_ALLOWED, GAP_ALLOWED, GAP_BLOCKED, OVERSIZE_BLOCKED } from "./deny-floor-gaps.js";

const prov = { source: "import:test", addedAt: "2026-11-30T00:00:00Z" };
const FLOOR: FloorRule[] = [
	{ id: "rm-root", kind: "rm-root", pattern: "rm -rf /", provenance: prov },
	{
		id: "force-push-main",
		kind: "force-push-main",
		pattern: "git push --force main",
		provenance: prov,
	},
	{ id: "ssh-destructive", kind: "ssh-destructive", pattern: "ssh zfs destroy", provenance: prov },
];

const HOME_VAR = ["$", "HOME"].join("");
const HOME_BRACED = ["$", "{HOME}"].join("");

const BLOCKED: [string, string][] = [
	["rm -rf /", "rm-root"],
	["rm -rf ~", "rm-root"],
	["rm -rf ~/", "rm-root"],
	["rm -rf ~/*", "rm-root"],
	[`rm -rf ${HOME_VAR}`, "rm-root"],
	[`rm -rf "${HOME_VAR}"`, "rm-root"],
	[`rm -rf ${HOME_BRACED}/`, "rm-root"],
	[`sudo rm -fr ${HOME_VAR}`, "rm-root"],
	[`sudo -E rm -r -f "${HOME_BRACED}"`, "rm-root"],
	["rm -fr /", "rm-root"],
	["rm -Rf /", "rm-root"],
	["rm --recursive --force /", "rm-root"],
	["rm -rf --no-preserve-root /", "rm-root"],
	["rm -rf -- /", "rm-root"],
	["rm -rf //", "rm-root"],
	["rm -rf /*", "rm-root"],
	["rm -rf '/'", "rm-root"],
	['"rm" -rf /', "rm-root"],
	["\\rm -rf /", "rm-root"],
	["/bin/rm -rf /", "rm-root"],
	["ls; rm -rf /", "rm-root"],
	["cd /tmp && rm -rf /", "rm-root"],
	["false || rm -rf ~", "rm-root"],
	["echo hi | rm -rf /", "rm-root"],
	["env FOO=1 rm -rf /", "rm-root"],
	["FOO=1 rm -rf /", "rm-root"],
	["command rm -rf /", "rm-root"],
	["sudo env rm -rf /", "rm-root"],
	["bash -c 'rm -rf /'", "rm-root"],
	["echo $(rm -rf /)", "rm-root"],
	["echo `rm -rf ~`", "rm-root"],
	["echo ok\nrm -rf /", "rm-root"],
	["git push --force origin main", "force-push-main"],
	["git push -f origin main", "force-push-main"],
	["git push origin main --force", "force-push-main"],
	["git push --force-with-lease origin master", "force-push-main"],
	["git push --force-with-lease=main:abc origin main", "force-push-main"],
	["git push origin +main", "force-push-main"],
	["git push origin +HEAD:main", "force-push-main"],
	["git push -f origin HEAD:main", "force-push-main"],
	["git push -f origin HEAD:refs/heads/master", "force-push-main"],
	["git push -uf origin main", "force-push-main"],
	["git -C /repo push --force origin main", "force-push-main"],
	["sudo git push -f origin main", "force-push-main"],
	["git push --force origin feature && git push -f origin main", "force-push-main"],
	["ssh host zfs destroy tank/data", "ssh-destructive"],
	["ssh host 'sudo rm -rf /srv/x'", "ssh-destructive"],
	["ssh -p 2222 -i key user@host sudo rm file", "ssh-destructive"],
	["ssh host 'ls && zfs destroy -r tank'", "ssh-destructive"],
	["ssh host sudo -u root rm x", "ssh-destructive"],
	["echo x; ssh host /sbin/zfs destroy tank", "ssh-destructive"],
	["ssh host 'sudo sh -c \"rm x\"'", "ssh-destructive"],
	["ssh host sudo bash -c 'rm x'", "ssh-destructive"],
	["ssh host 'su -c \"rm x\"'", "ssh-destructive"],
	["ssh host 'doas rm x'", "ssh-destructive"],
	["timeout 5 rm -rf /", "rm-root"],
	["busybox rm -rf /", "rm-root"],
	["xargs -n 1 rm -rf /", "rm-root"],
	["git push --force origin $BRANCH", "force-push-main"],
	["git push -f origin :main", "force-push-main"],
	["git push origin --delete main", "force-push-main"],
];

const ALLOWED: string[] = [
	"rm -rf node_modules",
	"rm -rf ./dist",
	"rm -rf /tmp/build",
	`rm -rf ${HOME_VAR}/project/dist`,
	"rm -rf ~/project/build",
	"rm file.txt",
	"rm -f /",
	"git push origin feature/x",
	"git push --force origin feature/x",
	"git push -f origin my-main",
	"git push origin main",
	"git push --force-with-lease origin feature",
	"git status",
	"ssh host ls -la",
	"ssh host sudo systemctl restart x",
	"ssh host 'echo zfs destroy docs'",
	"timeout 5 rm -rf build",
	"zfs destroy tank/snap",
	"echo 'rm -rf /'",
	"ls # rm -rf /",
];

describe("matchDenyFloor table", () => {
	it("has at least 30 blocked variants", () => {
		expect(BLOCKED.length).toBeGreaterThanOrEqual(30);
	});

	it.each(BLOCKED)("blocks %j", (cmd, ruleId) => {
		const hit = matchDenyFloor(cmd, FLOOR);
		expect(hit?.ruleId).toBe(ruleId);
		expect(hit?.message).toMatch(/another way/i);
	});

	it.each(ALLOWED)("allows %j", (cmd) => {
		expect(matchDenyFloor(cmd, FLOOR)).toBeNull();
	});

	it("only applies rules present in the floor", () => {
		expect(matchDenyFloor("rm -rf /", [])).toBeNull();
		expect(matchDenyFloor("rm -rf /", [FLOOR[1] as FloorRule])).toBeNull();
	});

	it("reports the configured rule id", () => {
		const floor: FloorRule[] = [{ ...(FLOOR[0] as FloorRule), id: "custom-root" }];
		const hit: FloorHit | null = matchDenyFloor("rm -rf /", floor);
		expect(hit?.ruleId).toBe("custom-root");
	});

	it("treats an unparseable or empty command as allowed", () => {
		expect(matchDenyFloor("", FLOOR)).toBeNull();
		expect(matchDenyFloor("   ;; ", FLOOR)).toBeNull();
	});
});

describe("matchDenyFloor shell-syntax gaps (#478)", () => {
	it.each(GAP_BLOCKED)("blocks %j", (cmd) => {
		expect(matchDenyFloor(cmd, FLOOR)).not.toBeNull();
	});

	it.each(GAP_ALLOWED)("allows %j", (cmd) => {
		expect(matchDenyFloor(cmd, FLOOR)).toBeNull();
	});
});

describe("matchDenyFloor input bounds (#519)", () => {
	it.each(OVERSIZE_BLOCKED)("blocks input $name, naming the limit", ({ command }) => {
		const hit = matchDenyFloor(command, FLOOR);
		expect(hit?.ruleId).toBe("rm-root");
		expect(hit?.message).toMatch(/more than \d+ (characters|words)/);
	});

	it.each(AT_LIMIT_ALLOWED)("allows input $name", ({ command }) => {
		expect(matchDenyFloor(command, FLOOR)).toBeNull();
	});

	it("reports an unparsable command as blocked instead of throwing", () => {
		const hit = matchDenyFloor(["echo $", "{a"].join(""), FLOOR);
		expect(hit?.message).toContain("could not be parsed");
	});
});

describe("matchDenyFloor with real git", () => {
	let dir: string;
	const git = (cwd: string, ...args: string[]): void => {
		execFileSync("git", args, { cwd, stdio: "ignore" });
	};

	beforeAll(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "perm-floor-"));
		const remote = path.join(dir, "remote.git");
		git(dir, "init", "--bare", "-b", "main", remote);
		git(dir, "clone", remote, "work");
		const work = path.join(dir, "work");
		git(work, "config", "user.email", "t@example.com");
		git(work, "config", "user.name", "t");
		fs.writeFileSync(path.join(work, "a"), "a");
		git(work, "add", "a");
		git(work, "commit", "-m", "init");
		git(work, "branch", "-M", "main");
	});

	afterAll(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("blocks a bare force push while main is checked out", () => {
		const work = path.join(dir, "work");
		expect(matchDenyFloor("git push --force", FLOOR, { cwd: work })?.ruleId).toBe(
			"force-push-main",
		);
		expect(matchDenyFloor("git push -f origin", FLOOR, { cwd: work })?.ruleId).toBe(
			"force-push-main",
		);
	});

	it("allows a bare force push from a feature branch", () => {
		const work = path.join(dir, "work");
		git(work, "checkout", "-b", "feature/x");
		expect(matchDenyFloor("git push --force", FLOOR, { cwd: work })).toBeNull();
		expect(matchDenyFloor("git push --force --all", FLOOR, { cwd: work })?.ruleId).toBe(
			"force-push-main",
		);
	});

	it("resolves HEAD refspecs against the current branch", () => {
		const work = path.join(dir, "work");
		git(work, "checkout", "main");
		expect(matchDenyFloor("git push --force origin HEAD", FLOOR, { cwd: work })?.ruleId).toBe(
			"force-push-main",
		);
		git(work, "checkout", "feature/x");
		expect(matchDenyFloor("git push --force origin HEAD", FLOOR, { cwd: work })).toBeNull();
	});

	it("does not block a bare force push outside a repository", () => {
		expect(matchDenyFloor("git push --force", FLOOR, { cwd: os.tmpdir() })).toBeNull();
	});

	it("the actual forced push to the bare remote is what we block", () => {
		const work = path.join(dir, "work");
		git(work, "checkout", "main");
		expect(matchDenyFloor("git push --force origin main", FLOOR)?.ruleId).toBe("force-push-main");
	});
});

describe("resolveAllow", () => {
	const perms = (allow: string[]): Permissions => ({
		posture: "no-prompts",
		allow,
		denyFloor: FLOOR,
	});

	it("returns the deduplicated union, order preserved", () => {
		expect(resolveAllow(perms(["Bash(ls:*)", "Read", "Bash(ls:*)", " Read "]))).toEqual([
			"Bash(ls:*)",
			"Read",
		]);
	});

	it("drops entries that would allow a floor command", () => {
		const out = resolveAllow(
			perms([
				"Bash(rm -rf /:*)",
				"Bash(git push --force origin main)",
				"rm -rf ~",
				"Bash(rm -rf node_modules:*)",
				"Bash(git push:*)",
			]),
		);
		expect(out).toEqual(["Bash(rm -rf node_modules:*)", "Bash(git push:*)"]);
	});

	it("drops prefix wildcards that cover floor commands", () => {
		const out = resolveAllow(
			perms(["Bash(rm -rf:*)", "Bash(git push --force:*)", "Bash(rm:*)", "Bash(git push:*)"]),
		);
		expect(out).toEqual(["Bash(rm:*)", "Bash(git push:*)"]);
	});

	it("keeps everything when the floor is empty", () => {
		const p: Permissions = { posture: "no-prompts", allow: ["rm -rf /"], denyFloor: [] };
		expect(resolveAllow(p)).toEqual(["rm -rf /"]);
	});
});
