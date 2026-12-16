import * as path from "node:path";
import { getPiConfigDir } from "../../../platform/paths.js";
import type { FloorRule, Policy } from "../schema.js";
import type { HarnessRender } from "../write.js";

/**
 * Pi renderer for the deny floor.
 * Spec: docs/specs/2026-11-30-cross-harness-policy-design.md (§Permissions, Pi column).
 * Pi has no native permission gate, so the floor is a generated extension that blocks
 * floor bash commands on `tool_call` (`{ block: true, reason }`, no prompt).
 * Extension API: @mariozechner/pi-coding-agent 1.5.0 (`pi.on("tool_call", handler)`,
 * `event.toolName`, `event.input.command`).
 */

export const PI_DENY_FLOOR_FILE = "ai-sync-deny-floor.ts";

/** Absolute path of the generated extension; inside the synced `extensions/` directory. */
export function piDenyFloorPath(): string {
	return path.join(getPiConfigDir(), "extensions", PI_DENY_FLOOR_FILE);
}

/**
 * Dependency-free port of `matchDenyFloor` (src/core/policy/permissions.ts), inlined into
 * the generated extension because Pi loads it outside the ai-sync package. Parity with the
 * real matcher is asserted by tests/core/policy/harness/pi.test.ts. "\x60" is a backtick.
 */
const MATCHER_SOURCE = String.raw`
const MAX_DEPTH = 4; const KEYWORDS = new Set(["{", "}", "!", "then", "do", "else", "elif", "if", "while", "until"]);
const PROTECTED = new Set(["main", "master"]); const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const base = (t) => t.replace(/\/+$/, "").split("/").pop() || t;
function toSegments(command) { const src = command.replace(/\r?\n/g, " ; ").replace(/\x60/g, " ; "); const segs = []; let cur = []; let tok = "";
let has = false; const endTok = () => { if (has) cur.push(tok); tok = ""; has = false; };
const endSeg = () => { endTok(); if (cur.length > 0) segs.push(cur); cur = []; }; for (let i = 0; i < src.length; i++) { const c = src[i];
if (c === "'") { has = true; const j = src.indexOf("'", i + 1); const end = j < 0 ? src.length : j; tok += src.slice(i + 1, end); i = end;
} else if (c === '"') { has = true; i++; while (i < src.length && src[i] !== '"') {
if (src[i] === "$" && /^\{[A-Za-z_][A-Za-z0-9_]*\}/.test(src.slice(i + 1))) { const e = src.indexOf("}", i); tok += "$" + src.slice(i + 2, e); i = e + 1; continue; }
if (src[i] === "\\" && i + 1 < src.length && '"\\$'.includes(src[i + 1])) i++; tok += src[i++]; }
} else if (c === "\\") { has = true; if (i + 1 < src.length) tok += src[++i]; }
else if (c === "$" && /^\{[A-Za-z_][A-Za-z0-9_]*\}/.test(src.slice(i + 1))) { const e = src.indexOf("}", i); has = true; tok += "$" + src.slice(i + 2, e); i = e; } else if (/\s/.test(c)) endTok(); else if (";&|()<>".includes(c)) endSeg();
else { has = true; tok += c; } } endSeg(); return segs; }
const WRAPPER_ARGS = { sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-r", "-t", "-U"],
doas: ["-u", "-C"], env: ["-u", "-C", "-S"], nice: ["-n"], timeout: ["-s", "-k", "--signal", "--kill-after"],
xargs: ["-n", "-I", "-P", "-L", "-s", "-d", "-E", "-a"], stdbuf: ["-i", "-o", "-e"], ionice: ["-c", "-n", "-p"], };
const WRAPPER_POSITIONALS = { timeout: 1 }; const WRAPPERS = new Set(["sudo", "doas", "env", "command", "nohup", "nice", "time", "exec",
"builtin", "timeout", "xargs", "busybox", "setsid", "stdbuf", "ionice"]);
function stripPrefix(seg) { let i = 0; while (i < seg.length) { const tok = seg[i]; if (KEYWORDS.has(tok) || ASSIGN.test(tok)) { i++; continue; }
const name = base(tok); if (!WRAPPERS.has(name)) break; i++; const withArg = WRAPPER_ARGS[name] || []; while (i < seg.length) { const next = seg[i];
if (next === "--") { i++; break; } if (next.startsWith("-") && next.length > 1) i += withArg.includes(next) ? 2 : 1;
else if (name === "env" && ASSIGN.test(next)) i++; else break; } i += Math.min(WRAPPER_POSITIONALS[name] || 0, Math.max(0, seg.length - i)); }
return seg.slice(i); }
function normalizeTarget(arg) { let t = arg.replace(/\/+/g, "/"); for (;;) { const next = t.replace(/\/(\.|\*)?$/, ""); if (next === t) break;
t = next; } return t; }
function isRootOrHome(arg) { const raw = arg.replace(/\/+/g, "/"); if (raw === "/" || /^\/(\.|\*|\.\/\*)?$/.test(raw)) return true;
const t = normalizeTarget(arg); if (t === "" || t === "~" || t === "$HOME") return true; const home = process.env.HOME;
return home !== undefined && home !== "/" && home !== "" && t === normalizeTarget(home); }
function matchRmRoot(args) { let recursive = false; const targets = []; let endOpts = false; for (const a of args) {
if (!endOpts && a === "--") endOpts = true; else if (!endOpts && a.startsWith("-") && a.length > 1) {
recursive = recursive || a === "--recursive" || (/^-[A-Za-z]+$/.test(a) && /[rR]/.test(a)); } else targets.push(a); }
return recursive && targets.some(isRootOrHome); }
const GIT_GLOBAL_WITH_ARG = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"];
const PUSH_WITH_ARG = ["-o", "--push-option", "--repo", "--receive-pack", "--exec"];
function refDestination(ref) { const stripped = ref.replace(/^\+/, ""); const dst = stripped.includes(":") ? stripped.split(":").pop() : stripped;
return dst.replace(/^refs\/heads\//, ""); }
function currentBranch(cwd) { try { const out = execFileSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], {
cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, }); return out.trim() || null; } catch { return null; } }
function matchForcePush(args, cwd) { let i = 0; while (i < args.length && args[i].startsWith("-")) i += GIT_GLOBAL_WITH_ARG.includes(args[i]) ? 2 : 1;
if (args[i] !== "push") return false; let force = false; let allRefs = false; const positional = []; let endOpts = false;
for (let j = i + 1; j < args.length; j++) { const a = args[j]; if (!endOpts && a === "--") endOpts = true;
else if (!endOpts && PUSH_WITH_ARG.includes(a)) j++; else if (!endOpts && a.startsWith("--")) {
if (a === "--force" || a.startsWith("--force-with-lease") || a === "--force-if-includes") force = true;
if (a === "--all" || a === "--mirror") allRefs = true; if (a === "--delete") force = true;
} else if (!endOpts && a.startsWith("-") && a.length > 1) { if (/f/.test(a)) force = true; } else positional.push(a); }
const refspecs = positional.slice(1); if (refspecs.some((r) => r.startsWith("+") && PROTECTED.has(refDestination(r)))) return true;
if (!force) return false; if (refspecs.some((r) => PROTECTED.has(refDestination(r)))) return true;
if (refspecs.some((r) => /[$()]/.test(r))) return true; if (refspecs.map(refDestination).some((d) => d === "HEAD" || d === "@")) {
const b = currentBranch(cwd); return b !== null && PROTECTED.has(b); } if (refspecs.length > 0) return false; if (allRefs) return true;
const b = currentBranch(cwd); return b !== null && PROTECTED.has(b); }
const SSH_WITH_ARG = ["-p", "-i", "-l", "-o", "-F", "-J", "-L", "-R", "-D", "-b", "-c", "-E", "-e", "-I", "-m", "-O", "-S", "-W", "-w", "-B"];
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
function suInner(args) { const c = args.indexOf("-c"); return c >= 0 && c + 1 < args.length ? args[c + 1] : null; }
function innerCommand(name, args) { if (name === "eval") return args.join(" "); if (!SHELLS.has(name)) return null;
const c = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a)); return c >= 0 && c + 1 < args.length ? args[c + 1] : null; }
function remoteDestructive(remote, sudo, depth) { if (depth > MAX_DEPTH) return false; for (const seg of toSegments(remote)) {
const cmd = stripPrefix(seg); if (cmd.length === 0) continue; const name = base(cmd[0]);
const escalated = sudo || seg.some((t) => ["sudo", "doas"].includes(base(t)) && t !== cmd[0]);
if (name === "zfs" && cmd.slice(1).find((t) => !t.startsWith("-")) === "destroy") return true; if (name === "rm" && escalated) return true;
const inner = name === "su" ? suInner(cmd.slice(1)) : innerCommand(name, cmd.slice(1));
if (inner !== null && remoteDestructive(inner, escalated || name === "su", depth + 1)) return true; } return false; }
function matchSsh(args) { let i = 0; while (i < args.length && args[i].startsWith("-")) i += SSH_WITH_ARG.includes(args[i]) ? 2 : 1;
return remoteDestructive(args.slice(i + 1).join(" "), false, 0); }
function matchKinds(seg, kinds, cwd) { const cmd = stripPrefix(seg); if (cmd.length === 0) return null; const name = base(cmd[0]);
const args = cmd.slice(1); if (kinds.has("rm-root") && name === "rm" && matchRmRoot(args)) return "rm-root";
if (kinds.has("force-push-main") && name === "git" && matchForcePush(args, cwd)) return "force-push-main";
if (kinds.has("ssh-destructive") && name === "ssh" && matchSsh(args)) return "ssh-destructive"; return null; }
function firstKind(command, kinds, cwd, depth) { if (depth > MAX_DEPTH) return null; for (const seg of toSegments(command)) {
const kind = matchKinds(seg, kinds, cwd); if (kind !== null) return kind; const cmd = stripPrefix(seg); if (cmd.length === 0) continue;
const inner = innerCommand(base(cmd[0]), cmd.slice(1)); if (inner !== null) { const nested = firstKind(inner, kinds, cwd, depth + 1);
if (nested !== null) return nested; } } return null; }
export function matchFloor(command, cwd) { if (FLOOR.length === 0 || command.trim() === "") return null; const byKind = new Map();
for (const rule of FLOOR) if (!byKind.has(rule.kind)) byKind.set(rule.kind, rule); const kind = firstKind(command, new Set(byKind.keys()), cwd, 0);
if (kind === null) return null; const rule = byKind.get(kind); return { ruleId: rule.id,
message: "Blocked by the deny floor (" + rule.id + "): this command is never allowed in any harness. Find another way to do this, or report it at the end of the task.",
}; }
`;

/** Source of the generated Pi extension for the given floor. */
export function piDenyFloorSource(floor: FloorRule[]): string {
	const data = JSON.stringify(floor.map((r) => ({ id: r.id, kind: r.kind })));
	return `// generated by ai-sync — do not edit
// Pi extension API: @mariozechner/pi-coding-agent 1.5.0 (tool_call event)
import { execFileSync } from "node:child_process";

const FLOOR = ${data};
${MATCHER_SOURCE}
export default function (pi) {
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "bash") return undefined;
    const command = event.input && event.input.command;
    // Fail closed: a bash call we cannot parse is blocked, never silently allowed.
    if (typeof command !== "string") return { block: true, reason: "Blocked by the deny floor: bash call without a string command." };
    try {
      const hit = matchFloor(command, process.cwd());
      return hit ? { block: true, reason: hit.message } : undefined;
    } catch (err) {
      return { block: true, reason: "Blocked by the deny floor: matcher error (" + String(err) + ")." };
    }
  });
}
`;
}

/** Render the Pi deny-floor extension; the whole file is owned by ai-sync. */
export function renderPiDenyFloor(p: Policy): HarnessRender {
	return {
		files: [
			{
				path: piDenyFloorPath(),
				format: "text",
				owned: [],
				next: piDenyFloorSource(p.permissions.denyFloor),
			},
		],
		unsupported: [],
	};
}
