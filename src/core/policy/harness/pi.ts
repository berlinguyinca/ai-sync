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
const BRACE_CAP = 64; const MAX_HEREDOCS = 64; const MAX_BRACE_OPENS = 128; const MAX_COMMAND_LENGTH = 262144; const MAX_WORDS = 50000; const OVERFLOW = "\u0000overflow"; const OPERATOR_CHARS = ";&|()";
function paramEnd(word, open) { let depth = 0; let quote = null; for (let i = open + 1; i < word.length; i++) { const c = word[i];
if (quote !== null) { if (c === quote) quote = null; else if (quote === '"' && c === "\\") i++; } else if (c === "\\") i++;
else if (c === "'" || c === '"') quote = c; else if (c === "{") depth++; else if (c === "}" && --depth === 0) return i; } return word.length - 1; }
const HOME_OPERATOR = /^[:#%/,^@+=?[\\-]/;
function normalizeHomeExpansions(word) { let out = ""; let quote = null; for (let i = 0; i < word.length; i++) { const c = word[i];
if (quote === "'") { if (c === "'") quote = null; } else if (c === "\\") { out += c + (word[i + 1] || ""); i++; continue; }
else if (c === "'" || c === '"') quote = quote === '"' && c === '"' ? null : (quote || c);
else if (c === "$" && word.startsWith("{HOME", i + 1) && HOME_OPERATOR.test(word[i + 6] || "")) { out += "$" + "{HOME}"; i = paramEnd(word, i); continue; }
out += c; } return out; }
function braceGroup(word, open) { const commas = []; let depth = 0; let quote = null; for (let i = open; i < word.length; i++) { const c = word[i];
if (quote !== null) { if (c === quote) quote = null; else if (quote === '"' && c === "\\") i++; } else if (c === "\\") i++;
else if (c === "'" || c === '"') quote = c; else if (c === "$" && word[i + 1] === "{") i = paramEnd(word, i); else if (c === "{" && word[i - 1] !== "$") depth++;
else if (c === "}" && depth > 0 && --depth === 0) return { end: i, commas }; else if (c === "," && depth === 1) commas.push(i); } return null; }
function tooManyBraceOpens(word) { let opens = 0; let quote = null; for (let i = 0; i < word.length; i++) { const c = word[i];
if (quote !== null) { if (c === quote) quote = null; else if (quote === '"' && c === "\\") i++; } else if (c === "\\") i++;
else if (c === "'" || c === '"') quote = c; else if (c === "$" && word[i + 1] === "{") i = paramEnd(word, i);
else if (c === "{" && ++opens > MAX_BRACE_OPENS) return true; } return false; }
function expandBraces(word) { let quote = null; for (let i = 0; i < word.length; i++) { const c = word[i];
if (quote !== null) { if (c === quote) quote = null; else if (quote === '"' && c === "\\") i++; } else if (c === "\\") i++;
else if (c === "'" || c === '"') quote = c; else if (c === "$" && word[i + 1] === "{") i = paramEnd(word, i); else if (c === "{" && word[i - 1] !== "$") { const group = braceGroup(word, i);
if (group === null || group.commas.length === 0) continue; const cuts = [i, ...group.commas, group.end]; const out = [];
for (let k = 0; k + 1 < cuts.length; k++) { const alt = word.slice(cuts[k] + 1, cuts[k + 1]);
const more = expandBraces(word.slice(0, i) + alt + word.slice(group.end + 1)); if (more === null) return null; out.push(...more);
if (out.length > BRACE_CAP) return null; } return out; } } return [word]; }
const ANSI_SIMPLE = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
function decodeAnsiC(body) { const escapeRe = /\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|[\s\S])/g;
return body.replace(escapeRe, (whole, e) => { const simple = ANSI_SIMPLE[e]; if (simple !== undefined) return simple;
if (/^[xuU]/.test(e)) return String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(e.slice(1), 16)));
if (/^[0-7]/.test(e)) return String.fromCharCode(Number.parseInt(e, 8) & 0xff); return whole; }); }
function closingQuote(command, open, escapes) { const q = command[open]; let j = open + 1;
while (j < command.length && command[j] !== q) j += escapes && command[j] === "\\" ? 2 : 1; return Math.min(j, command.length); }
function rewriteHeredocs(command) { const re = /<<-?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/g; let out = ""; let pos = 0; let openers = 0;
for (let m = re.exec(command); m !== null; m = re.exec(command)) { if (++openers > MAX_HEREDOCS) throw new Error("too many heredocs"); if (m.index < pos || (m.index > 0 && command[m.index - 1] === "<")) continue;
const delim = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]; const eol = command.indexOf("\n", re.lastIndex); if (eol < 0) continue;
const lines = command.slice(eol + 1).split("\n"); const end = lines.findIndex((l) => l.trim() === delim); if (end < 0) continue;
const body = lines.slice(0, end).join("\n"); const quoted = "'" + body.replace(/'/g, "'\\''") + "'";
out += command.slice(pos, m.index) + "<<< " + quoted + command.slice(re.lastIndex, eol) + "\n" + body + "\n"; pos = eol + 1 + lines.slice(0, end + 1).join("\n").length; re.lastIndex = pos; }
return pos === 0 ? command : out + command.slice(pos); }
function prepare(source) { const command = rewriteHeredocs(source); const out = []; let word = ""; let inWord = false; let skip = false; const endWord = () => { if (!inWord) return;
const expanded = tooManyBraceOpens(word) ? null : expandBraces(normalizeHomeExpansions(word)); if (!skip || word.includes("\x60")) out.push(expanded === null ? OVERFLOW : expanded.join(" ")); skip = false; word = ""; inWord = false; };
for (let i = 0; i < command.length; i++) { const c = command[i]; if (c === "$" && command[i + 1] === "'") { const end = closingQuote(command, i + 1, true);
const decoded = decodeAnsiC(command.slice(i + 2, end)); word += "'" + decoded.replace(/'/g, "'\\''") + "'"; inWord = true; i = end;
} else if (c === "$" && command[i + 1] === '"') { // locale quoting: plain double quotes
} else if (c === "'" || c === '"') { const end = closingQuote(command, i, c === '"'); const raw = command.slice(i, end + 1); word += c === '"' ? raw.replace(/\\\r?\n/g, "") : raw; inWord = true; i = end;
} else if (c === "\\" && /^\r?\n/.test(command.slice(i + 1, i + 3))) { i += command[i + 1] === "\r" ? 2 : 1;
} else if (c === "\\") { word += c + (command[i + 1] || ""); inWord = true; i++;
} else if (c === "<" && command.startsWith("<(", i)) { endWord(); skip = false; out.push(" <( "); i += 1;
} else if (c === "<" && command.startsWith("<<<", i)) { if (/^[0-9]+$/.test(word)) word = ""; if (word === "") inWord = false; endWord(); skip = false; out.push(" <<< "); i += 2;
} else if (c === "<" || c === ">") { if (/^[0-9]+$/.test(word)) word = ""; if (word === "") inWord = false; endWord(); skip = true; out.push(" "); if (command[i + 1] === "&" || (c === ">" && command[i + 1] === "|")) i++;
} else if (c === "&" && command[i + 1] === ">") { endWord();
} else if (c === "#" && !inWord && out[out.length - 1] !== ")") { while (i + 1 < command.length && command[i + 1] !== "\n") i++; } else if (c === "#") { word += "\\#"; inWord = true; }
else if (/\s/.test(c) || OPERATOR_CHARS.includes(c)) { endWord(); if (c !== " " && c !== "\t") skip = false; out.push(c); } else { word += c; inWord = true; } }
endWord(); return out.join(""); }
const base = (t) => t.replace(/\/+$/, "").split("/").pop() || t;
let paramWork = 0; let paramCovered = -1; let paramCoveredDq = false; const MAX_PARAM_WORK = 2000000;
function checkParam(src, i, inDq) { if (src[i - 1] === "$") return; if (src[i + 2] === "}") throw new Error("Bad substitution"); if (i < paramCovered && inDq === paramCoveredDq) return;
let depth = 1; let v = i + 2; while (depth > 0 && v < src.length && (inDq ? src[v] !== '"' : !/[\s;&|()<>]/.test(src[v]))) { if (src[v] === "{" && src[v - 1] === "$") depth++; else if (src[v] === "}") depth--; v++; }
paramWork += v - i; if (paramWork > MAX_PARAM_WORK) throw new Error("too many parameter expansions"); if (depth !== 0) throw new Error("Bad substitution"); paramCovered = v; paramCoveredDq = inDq; }
function toEntries(command) { paramCovered = -1; let open = false; const src = prepare(command).replace(/\r?\n/g, " ; ").replace(/\x60/g, () => { open = !open; return open ? " $( " : " ) "; }); const segs = []; let cur = []; let tok = ""; let pending = "";
let has = false; const endTok = () => { if (has) cur.push(tok); tok = ""; has = false; };
const endSeg = () => { endTok(); if (cur.length > 0) { segs.push({ seg: cur, op: pending }); pending = ""; } cur = []; }; for (let i = 0; i < src.length; i++) { const c = src[i];
if (c === "'") { has = true; const j = src.indexOf("'", i + 1); const end = j < 0 ? src.length : j; tok += src.slice(i + 1, end); i = end;
} else if (c === '"') { has = true; i++; while (i < src.length && src[i] !== '"') {
if (src[i] === "$" && /^\{[A-Za-z_][A-Za-z0-9_]*\}/.test(src.slice(i + 1))) { const e = src.indexOf("}", i); tok += "$" + src.slice(i + 2, e); i = e + 1; continue; }
if (src[i] === "$" && src[i + 1] === "{") { checkParam(src, i, true); let depth = 1; let e = i + 2; while (depth > 0 && e < src.length) { if (src[e] === "{" && src[e - 1] === "$") depth++; else if (src[e] === "}") depth--; e++; }
if (depth === 0) { tok += "$" + src.slice(i + 2, e - 1); i = e; continue; } }
if (src[i] === "\\" && i + 1 < src.length && '"\\$'.includes(src[i + 1])) i++; tok += src[i++]; }
} else if (c === "\\") { has = true; if (i + 1 < src.length) tok += src[++i]; }
else if (c === "$" && /^\{[A-Za-z_][A-Za-z0-9_]*\}/.test(src.slice(i + 1))) { const e = src.indexOf("}", i); has = true; tok += "$" + src.slice(i + 2, e); i = e; } else if (c === "$" && src[i + 1] === "{") { checkParam(src, i, false); has = true; tok += c; } else if (/\s/.test(c)) endTok(); else if (";&|()<>".includes(c)) { endSeg(); pending += c; }
else { has = true; tok += c; } } endSeg(); return segs; }
const toSegments = (command) => toEntries(command).map((e) => e.seg);
const WRAPPER_ARGS = { sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-r", "-t", "-U", "--user", "--group", "--host", "--prompt", "--close-from", "--chdir", "--chroot", "--role", "--type", "--other-user", "--command-timeout"],
doas: ["-u", "-C"], exec: ["-a"], env: ["-u", "-C", "-S", "-a", "-P", "--unset", "--chdir", "--argv0"], nice: ["-n", "--adjustment"], timeout: ["-s", "-k", "--signal", "--kill-after"],
xargs: ["-n", "-I", "-P", "-L", "-s", "-d", "-E", "-a", "--max-args", "--max-procs", "--max-chars", "--delimiter", "--arg-file", "--process-slot-var"],
stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"], ionice: ["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"],
watch: ["-n", "--interval"], flock: ["-w", "-E", "--timeout", "--wait", "--conflict-exit-code"],
strace: ["-o", "-e", "-p", "-s", "-u", "-E", "-a", "-b", "-I", "-P", "-S", "-O", "-X", "-U", "--syscall-limit", "--output", "--trace", "--abbrev", "--env", "--user", "--string-limit", "--signal", "--status", "--inject", "--fault", "--trace-path", "--summary-sort-by", "--columns", "--attach", "--raw", "--verbose", "--read", "--write", ],
pkexec: ["-u", "--user"], runuser: ["-u", "-g", "-G", "-s", "-w", "--user", "--group", "--supp-group", "--shell", "--whitelist-environment"], };
const WRAPPER_POSITIONALS = { timeout: 1 }; const COMMAND_STRING_WRAPPERS = new Set(["flock", "runuser"]);
const WRAPPERS = new Set(["sudo", "doas", "env", "command", "nohup", "nice", "time", "exec",
"builtin", "timeout", "xargs", "busybox", "setsid", "stdbuf", "ionice", "watch", "flock", "strace", "pkexec", "runuser"]);
function clusterTakesNext(opt, withArg) { if (!/^-[A-Za-z0-9]{2,}$/.test(opt)) return false;
for (let k = 1; k < opt.length; k++) { if (withArg.includes("-" + opt[k])) return k === opt.length - 1; } return false; }
function commandString(tok, following) { if (tok === "-c" || tok === "--command" || tok === "--session-command" || /^-[A-Za-z]+c$/.test(tok)) return following === undefined ? null : { value: following, used: 2 };
if (tok.startsWith("--command=")) return { value: tok.slice(10), used: 1 };
if (tok.startsWith("--session-command=")) return { value: tok.slice(18), used: 1 }; const attached = /^-c([\s\S]+)$/.exec(tok); return attached === null ? null : { value: attached[1], used: 1 }; }
function envSplitString(tok, following) { if (tok === "--split-string") return following === undefined ? null : { value: following, used: 2 };
if (tok.startsWith("--split-string=")) return { value: tok.slice(15), used: 1 };
if (/^-[A-Za-z]*S$/.test(tok)) return following === undefined ? null : { value: following, used: 2 };
const attached = /^-[A-Za-z]*S([\s\S]+)$/.exec(tok); return attached === null ? null : { value: attached[1], used: 1 }; }
function shellQuote(word) { return "'" + word.replace(/'/g, "'\\''") + "'"; }
function xargsReplace(tok, following) { if (tok === "--replace") return "{}"; if (tok.startsWith("--replace=")) return tok.slice(10) || "{}";
const upper = /^-[A-Za-z0-9]*I([\s\S]*)$/.exec(tok); if (upper !== null) return upper[1] || (following === undefined ? null : following);
const lower = /^-[A-Za-z0-9]*i([\s\S]*)$/.exec(tok); return lower === null ? null : lower[1] || "{}"; }
function runsReplacement(text, replace) { const entries = toEntries(text);
if (entries.some((e) => e.seg.some((t) => ASSIGN.test(t) && t.includes(replace))) && runsExpansion(text)) return true; return entries.some((e, k) => { const cmd = stripPrefix(e.seg); if (cmd.length === 0) return false; if (cmd[0].includes(replace)) return true;
const inner = innerCommand(base(cmd[0]), cmd.slice(1)); if (inner !== null && inner !== text && runsReplacement(inner, replace)) return true;
const fed = entries[k - 1]; return fed !== undefined && isPipe(e.op) && readsStdin(cmd) && fed.seg.some((w) => w.includes(replace)); }); }
function xargsShell(rest, replace) { if (replace === null || rest.length === 0) return rest; const name = base(rest[0]);
if (name === "ssh") { const { command } = sshSplit(rest.slice(1)); const runs = command.length > 0 && runsReplacement(command.join(" "), replace); return runs ? rest.slice(0, rest.length - command.length) : rest; } const text = innerCommand(name, rest.slice(1));
if (text === null || !runsReplacement(text, replace)) return rest; return [SHELLS.has(name) ? rest[0] : "sh"]; }
function stripPrefix(seg) { let i = 0; let replace = null; while (i < seg.length) { const tok = seg[i]; if (KEYWORDS.has(tok) || ASSIGN.test(tok)) { i++; continue; }
const name = base(tok); if (!WRAPPERS.has(name)) break; i++; const withArg = WRAPPER_ARGS[name] || []; let lead = name === "runuser" || name === "flock" ? 1 : 0; let userGiven = false; let execForm = false;
while (i < seg.length) { const next = seg[i]; const split = name === "env" ? envSplitString(next, seg[i + 1]) : null;
if (split !== null) { const rest = seg.slice(i + split.used).map(shellQuote); return stripPrefix(["sh", "-c", ["env", split.value.split("\\c")[0].replace(/\\_/g, " "), ...rest].join(" ")]); }
const cmdStr = COMMAND_STRING_WRAPPERS.has(name) ? commandString(next, seg[i + 1]) : null;
if (cmdStr !== null) return stripPrefix(["sh", "-c", cmdStr.value, ...seg.slice(i + cmdStr.used)]);
if (next === "--") { i++; if (lead > 0 && !userGiven) { lead--; i++; continue; } break; }
if ((name === "runuser" || name === "env") && next === "-") i++; else if (next.startsWith("-") && next.length > 1) { if (name === "runuser" && (/^--user(=|$)/.test(next) || /^-[A-Za-z]*u/.test(next))) userGiven = true;
if (name === "watch" && (next === "-x" || next === "--exec")) execForm = true; if (name === "xargs") { const r = xargsReplace(next, seg[i + 1]); if (r !== null) replace = r; } i += withArg.includes(next) || clusterTakesNext(next, withArg) ? 2 : 1; }
else if (name === "env" && ASSIGN.test(next)) i++; else if (lead > 0 && !userGiven) { lead--; i++; } else break; }
if (name === "watch" && !execForm && i < seg.length) return stripPrefix(["sh", "-c", seg.slice(i).join(" ")]);
i += Math.min(WRAPPER_POSITIONALS[name] || 0, Math.max(0, seg.length - i)); }
return xargsShell(seg.slice(i), replace); }
function normalizeTarget(arg) { let t = arg.replace(/\/+/g, "/"); for (;;) { const next = t.replace(/\/(\.|\*)?$/, ""); if (next === t) break;
t = next; } return t; }
function resolveDots(raw) { const stack = []; for (const seg of raw.split("/")) { if (seg === "" || seg === ".") continue; const top = stack[stack.length - 1];
if (seg !== "..") stack.push(seg); else if (top === "~" || top === "$HOME") return "/"; else if (top !== undefined && top !== "..") stack.pop();
else if (!raw.startsWith("/")) stack.push(".."); } return (raw.startsWith("/") ? "/" : "") + stack.join("/"); }
const PROC_ROOT = /^\/proc\/(?:self|thread-self|[0-9]+)(?:\/task\/[0-9]+)?\/root(?=\/|\$|$)/;
function stripProcRoot(raw) { let t = raw.startsWith("/proc/") ? raw.replace(/\/\.(?=\/|$)/g, "") : raw;
while (PROC_ROOT.test(t)) t = t.replace(PROC_ROOT, "") || "/";
return t.startsWith("/$HOME") && (t.length === 6 || t[6] === "/") ? t.slice(1) : t; }
function isRootOrHome(arg) { if (arg.startsWith(OVERFLOW)) return true; let raw = stripProcRoot(arg.replace(/\/+/g, "/"));
if (raw.split("/").includes("..")) { raw = stripProcRoot(resolveDots(raw)); if (raw === "") return false; }
if (raw === "/" || /^\/(\.|\*|\.\/\*)?$/.test(raw) || /^\/[*?[]/.test(raw)) return true;
const t = normalizeTarget(raw); if (t === "" || t === "~" || t === "$HOME") return true; const home = process.env.HOME;
return home !== undefined && home !== "/" && home !== "" && t === normalizeTarget(home); }
function matchRmRoot(args) { let recursive = false; const targets = []; let endOpts = false; for (const a of args) {
if (!endOpts && a === "--") endOpts = true; else if (!endOpts && a.startsWith("-") && a.length > 1) {
recursive = recursive || a === "--recursive" || (/^-[A-Za-z]+$/.test(a) && /[rR]/.test(a)); } else targets.push(a); }
return recursive && targets.some(isRootOrHome); }
const GIT_GLOBAL_WITH_ARG = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"];
const PUSH_LONG_WITH_ARG = ["push-option", "repo", "receive-pack", "exec"];
const PUSH_LONG_FORCING = ["force", "force-with-lease", "force-if-includes", "delete", "mirror"];
function abbrevOf(a, names) { const name = a.slice(2).split("=")[0]; return name.length > 0 && names.some((n) => n.startsWith(name)); }
function destProtected(ref) { const dst = refDestination(ref).replace(/^(refs\/)?heads\//, "").replace(/[*?]*\*[*?]*/g, "*"); if (PROTECTED.has(dst)) return true; if (!/[*?[]/.test(dst)) return false;
const pattern = dst.split(/(\[[^\]]*\]?|\*|\?)/).map((t) => (t === "*" ? ".*" : t[0] === "?" || t[0] === "[" ? "." : t.replace(/[.+^(){}|\\$]/g, "\\$&"))).join("");
const re = new RegExp("^" + pattern + "$"); return [...PROTECTED].some((b) => re.test(b) || re.test("refs/heads/" + b)); }
function refDestination(ref) { const stripped = ref.replace(/^\+/, ""); const dst = stripped.includes(":") ? stripped.split(":").pop() : stripped;
return dst.replace(/^refs\/heads\//, ""); }
function currentBranch(cwd) { try { const out = execFileSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], {
cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, }); return out.trim() || null; } catch { return null; } }
function matchForcePush(args, cwd) { let i = 0; while (i < args.length && args[i].startsWith("-")) i += GIT_GLOBAL_WITH_ARG.includes(args[i]) ? 2 : 1;
if (args[i] !== "push") return false; let force = false; let allRefs = false; let repoOpt = false; const positional = []; let endOpts = false;
for (let j = i + 1; j < args.length; j++) { const a = args[j]; if (!endOpts && a === "--") endOpts = true;
else if (!endOpts && a === "-o") j++; else if (!endOpts && a.startsWith("--")) {
if (abbrevOf(a, PUSH_LONG_FORCING)) force = true; if (abbrevOf(a, ["all", "mirror"])) allRefs = true;
if (abbrevOf(a, ["repo"])) repoOpt = true; if (!a.includes("=") && abbrevOf(a, PUSH_LONG_WITH_ARG)) j++;
} else if (!endOpts && a.startsWith("-") && a.length > 1) { if (/^-[^o]*[fd]/.test(a)) force = true; } else positional.push(a); }
const refspecs = repoOpt ? positional : positional.slice(1); if (refspecs.some((r) => (r.startsWith("+") || /^:/.test(r)) && destProtected(r))) return true;
if (!force) return false; if (refspecs.some(destProtected)) return true;
if (refspecs.some((r) => (/[$()]/.test(r) || r.startsWith(OVERFLOW)))) return true; if (refspecs.map(refDestination).some((d) => d === "HEAD" || d === "@")) {
const b = currentBranch(cwd); return b !== null && PROTECTED.has(b); } if (refspecs.length > 0) return false; if (allRefs) return true;
const b = currentBranch(cwd); return b !== null && PROTECTED.has(b); }
const SSH_VALUE_LETTERS = "pilFJLRDbcEeImOSWwBQo"; const REMOTE_COMMAND_OPTION = /^\s*RemoteCommand\s*(?:=\s*|\s+)([\s\S]*)$/i;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "mksh", "rbash", "yash", "fish", "csh", "tcsh", "ksh93", "oksh", "pdksh", "posh", "rksh", "rzsh"]);
const SHELL_OPT_ARG = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
function optArgCount(a) { if (SHELL_OPT_ARG.has(a)) return 1; return /^[-+][A-Za-z]{2,}$/.test(a) ? (a.match(/[oO]/g) || []).length : 0; }
function operandIndex(args, from) { let j = from; while (j < args.length) { const a = args[j]; if (a === "--") { j++; break; }
if (!/^[-+]./.test(a)) break; j += 1 + optArgCount(a); } return j < args.length ? j : -1; }
function commandFlags(name, a) { if (name !== "fish") return /^-[A-Za-z]*c[A-Za-z]*$/.test(a) ? 1 : 0; if (a === "--command" || a === "--init-command") return 1;
return /^-[A-Za-z]*[cC][A-Za-z]*$/.test(a) ? (a.match(/[cC]/g) || []).length : 0; }
function shellCommandStrings(name, args) { const out = []; const fish = name === "fish"; for (let i = 0; i < args.length; i++) { const a = args[i];
const long = fish ? /^--(?:command|init-command)=([\s\S]*)$/.exec(a) : null; if (long !== null) out.push(long[1]);
const attached = fish ? /^-[cC]([^A-Za-z-][\s\S]*|[\s\S]*\s[\s\S]*)$/.exec(a) : null; if (attached !== null) out.push(attached[1]);
const flags = commandFlags(name, a); let from = i + 1 + optArgCount(a); for (let n = 0; n < flags; n++) { const at = operandIndex(args, from); if (at < 0) break; out.push(args[at]); from = at + 1; }
if (flags > 0 && !fish) break; if (flags > 0) i = from - 1; } return out; }
function innerCommand(name, args) { if (name === "eval") return args.join(" ");
if (name === "su" || name === "script") { for (let i = 0; i < args.length; i++) { const found = commandString(args[i], args[i + 1]); if (found !== null) return found.value; } return null; }
if (name === "sg") { const g = args.findIndex((a) => !a.startsWith("-")); if (g < 0) return null; const rest = args.slice(g + 1);
const text = (rest[0] === "-c" ? rest.slice(1) : rest).join(" "); return text === "" ? null : text; }
if (!SHELLS.has(name)) return null; const strings = shellCommandStrings(name, args); return strings.length > 0 ? strings.join(" ; ") : null; }
const STDIN_PATH = /^\/(dev\/(stdin|fd\/0+)|proc\/(self|thread-self|\d+|\$\$|\$\{?\w+\}?)(\/task\/(\d+|\$\$|\$\{?\w+\}?))?\/fd\/0+)$/;
const isStdinPath = (a) => STDIN_PATH.test(a.startsWith("/") ? resolveDots(a) : a);
const STDIN_READERS = new Set(["cat", "tac", "head", "tail", "dd"]);
const STDIN_FILTERS = new Set(["sed", "tr", "grep", "egrep", "fgrep", "awk", "gawk", "cut", "sort", "uniq", "rev", "fold", "nl", "tee", "base64", "xxd", "paste", "fmt"]);
function copiesStdin(seg) { const cmd = stripPrefix(seg); const name = cmd.length === 0 ? "" : base(cmd[0]); if (STDIN_FILTERS.has(name)) return true; if (!STDIN_READERS.has(name)) return false;
return cmd.slice(1).every((a) => { if (name === "dd") return !a.startsWith("if=") || isStdinPath(a.slice(3)); return a === "-" || a.startsWith("-") || /^\+?\d+$/.test(a) || isStdinPath(a); }); }
function substitutionCopiesStdin(text) { if (!/\$\(|\x60/.test(text)) return false; const redirect = /(?:\$\(|\x60)\s*<\s*["']?([^\s)\x60"']+)/.exec(text);
if (redirect !== null && isStdinPath(redirect[1])) return true; return toEntries(text).some((e) => copiesStdin(e.seg)); }
const isStdinFlag = (a) => a === "-" || /^-[A-Za-z]*s[A-Za-z]*$/.test(a);
function innerReadsStdin(inner) { if (substitutionCopiesStdin(inner) || groupRunsStdin(toEntries(inner))) return true; const first = toSegments(inner)[0]; const cmd = first === undefined ? [] : stripPrefix(first); return cmd.length > 0 ? readsStdin(cmd) : first !== undefined && loginShell(first); }
function readsStdin(cmd) { const name = base(cmd[0]); const args = cmd.slice(1); const inner = innerCommand(name, args);
if (name === "su" || name === "sg") return inner === null || innerReadsStdin(inner);
const sourced = name === "source" || name === "."; if (!(SHELLS.has(name) || sourced)) return false; if (inner !== null) return innerReadsStdin(inner);
for (let i = 0; i < args.length; i++) { const a = args[i]; if (a === "--") { const script = args[i + 1]; return script === undefined || isStdinPath(script) || args.slice(0, i).some(isStdinFlag); }
if (isStdinFlag(a) || isStdinPath(a)) return true; if (/^[-+]./.test(a)) i += optArgCount(a); else return false; } return true; }
const isPipe = (op) => /^\|&?$/.test(op.replace(/[()]/g, "")); const isBoundary = (op) => /[;&]|\|\|/.test(op);
const unquoteConfig = (v) => /^"[\s\S]*"$/.test(v.trim()) ? v.trim().slice(1, -1) : v;
function sshSplit(args) { const remoteCommands = []; let hostSeen = false; let i = 0;
while (i < args.length) { const arg = args[i];
if (arg === "--") { i++; if (!hostSeen) { hostSeen = true; i++; } break; }
if (!arg.startsWith("-") || arg === "-") { if (hostSeen) break; hostSeen = true; i++; continue; }
i++;
for (let k = 1; k < arg.length; k++) { const letter = arg[k]; if (!SSH_VALUE_LETTERS.includes(letter)) continue;
const value = k + 1 < arg.length ? arg.slice(k + 1) : (args[i++] ?? "");
if (letter === "o") { const match = REMOTE_COMMAND_OPTION.exec(value); if (match !== null) remoteCommands.push(unquoteConfig(match[1])); }
break; } }
return { command: args.slice(i), remoteCommands }; }
function sshSink(cmd) { if (base(cmd[0]) !== "ssh") return null; const args = cmd.slice(1); const { command, remoteCommands } = sshSplit(args); const text = command.length > 0 ? command.join(" ") : (remoteCommands[0] ?? "");
if (text.trim() === "") return { escalated: false }; const first = toSegments(text)[0]; const inner = first === undefined ? [] : stripPrefix(first);
const sink = inner.length === 0 ? first !== undefined && loginShell(first) : readsStdin(inner); if (!sink) return null;
return { escalated: (first || []).some((t) => ["sudo", "doas", "su"].includes(base(t))) }; }
function loginShell(seg) { const at = seg.findIndex((t) => ["sudo", "doas"].includes(base(t))); if (at < 0) return false;
if (at > 0 && stripPrefix([...seg.slice(0, at), "x"]).length !== 1) return false;
return seg.slice(at).some((t) => /^-[A-Za-z]*[si]/.test(t) || t === "--login" || t === "--shell"); }
const count = (s, c) => s.split(c).length - 1;
const COMPOUND_OPEN = new Set(["for", "while", "until", "if", "case", "select"]); const COMPOUND_CLOSE = new Set(["done", "fi", "esac"]); const COMPOUND_LEAD = new Set(["do", "then", "else", "elif", "!"]);
function compoundDelta(seg) { if (COMPOUND_CLOSE.has(seg[0])) return 1; let i = 0; while (i < seg.length && COMPOUND_LEAD.has(seg[i])) i++; return COMPOUND_OPEN.has(seg[i]) ? -1 : 0; }
function substitutionInput(text) { if (!/\$\(|\x60/.test(text)) return null; return { words: toEntries(text).flatMap((e) => e.seg), remote: false, escalated: false, literal: true }; }
function followingSubstitution(entries, k) { const next = entries[k + 1]; if (next === undefined || !next.op.startsWith("(")) return null; const segs = [next.seg];
let depth = count(next.op, "(") - count(next.op, ")"); for (let j = k + 2; j < entries.length && depth > 0; j++) { const e = entries[j]; depth += count(e.op, "(") - count(e.op, ")"); if (depth <= 0) break; segs.push(e.seg); } return segs; }
function groupBody(entries, k) { const first = entries[k]; let depth = count(first.op, "(") - count(first.op, ")") + (first.seg[0] === "{" ? 1 : 0); depth -= compoundDelta(first.seg); if (depth <= 0) return [];
const body = [first]; for (let m = k + 1; m < entries.length; m++) { const e = entries[m]; depth += count(e.op, "(") - count(e.op, ")"); if (depth <= 0) break; body.push(e);
depth += (e.seg[0] === "{" ? 1 : 0) - (e.seg[0] === "}" ? 1 : 0) - compoundDelta(e.seg); if (depth <= 0) break; } return body; }
const LINE_READERS = new Set(["read", "mapfile", "readarray"]);
function runsExpansion(text) { return toSegments(text).some((seg) => { const cmd = stripPrefix(seg); return cmd.length > 0 && cmd[0].startsWith("$"); }); }
function runsVariable(cmd) { const name = base(cmd[0]); const inner = innerCommand(name, cmd.slice(1)); if (inner !== null) return runsExpansion(inner);
if (name === "ssh") { const { command, remoteCommands } = sshSplit(cmd.slice(1)); return [command.join(" "), ...remoteCommands].some((text) => runsExpansion(text) || toSegments(text).some((seg) => { const inner = stripPrefix(seg); return inner.length > 0 && runsVariable(inner); })); } return cmd[0].startsWith("$"); }
function runsStdin(cmd) { if (base(cmd[0]) === "eval") return substitutionCopiesStdin(cmd.slice(1).join(" ")); return readsStdin(cmd); }
function groupRunsStdin(body) { const cmds = body.map((e) => stripPrefix(e.seg)).filter((c) => c.length > 0); if (cmds.some(runsStdin)) return true;
const reads = cmds.some((c) => LINE_READERS.has(base(c[0])) || copiesStdin(c)); return reads && cmds.some(runsVariable); }
function feederWords(entries, k) { const entry = entries[k]; let depth = count(entry.op, ")"); const grouped = depth > 0 || (entries[k - 1] !== undefined && entries[k - 1].seg[0] === "}"); const words = [];
for (let m = k - 1; m >= 0; m--) { const e = entries[m]; words.unshift(...e.seg); depth += count(e.op, ")") - count(e.op, "(");
depth += (e.seg[0] === "}" ? 1 : 0) - (e.seg[0] === "{" ? 1 : 0); depth += compoundDelta(e.seg); if (grouped ? depth <= 0 : depth <= 0 && isBoundary(e.op)) { const passes = entries.slice(m, k).some((g) => copiesStdin(g.seg)); return grouped && isPipe(e.op) && passes ? [...feederWords(entries, m), ...words] : words; } } return words; }
function runsRemote(body) { return body.some((e) => { const cmd = stripPrefix(e.seg); return cmd.length > 0 && base(cmd[0]) === "ssh" && runsVariable(cmd); }); }
const remoteSink = (body) => ({ remote: true, escalated: body.some((e) => e.seg.some((t) => ["sudo", "doas", "su"].includes(base(t)))) });
function fedInputs(entries) { const out = []; entries.forEach((entry, k) => { const cmd = stripPrefix(entry.seg); let evalSink = false;
if (cmd.length > 0 && base(cmd[0]) === "eval") { const text = cmd.slice(1).join(" "); const input = substitutionInput(text);
if (input !== null) out.push(input); const bare = followingSubstitution(entries, k); if (bare !== null) { out.push({ words: bare.flat(), remote: false, escalated: false, literal: true }); evalSink = bare.some(copiesStdin); }
evalSink = evalSink || substitutionCopiesStdin(text); if (!evalSink) return; }
const ssh = evalSink || cmd.length === 0 ? null : sshSink(cmd);
const body = evalSink ? [] : groupBody(entries, k); const groupSink = groupRunsStdin(body);
const shell = evalSink || groupSink || (cmd.length === 0 ? loginShell(entry.seg) : readsStdin(cmd)); if (!shell && ssh === null) return;
const sink = { remote: ssh !== null, escalated: ssh === null ? false : ssh.escalated };
const sinks = groupSink && runsRemote(body) ? [sink, remoteSink(body)] : [sink];
if (isPipe(entry.op)) { for (const s of sinks) out.push({ words: feederWords(entries, k), ...s }); }
const next = entries[groupSink ? k + body.length : k + 1]; if (next !== undefined && (next.op.endsWith("<<<") || next.op.endsWith("<("))) { const words = [...next.seg];
for (let j = (groupSink ? k + body.length : k + 1) + 1; j < entries.length && entries[j].op.startsWith("("); j++) words.push(...entries[j].seg); for (const s of sinks) out.push({ words, ...s }); } }); return out; }
const VERB_KINDS = { rm: "rm-root", git: "force-push-main", ssh: "ssh-destructive" };
const TEXT_STARTS = new Set([...Object.keys(VERB_KINDS), ...SHELLS, ...WRAPPERS, "su", "sg", "eval", "find", "zfs"]);
function fedTexts(words) { const tails = words.map((w, i) => (TEXT_STARTS.has(base(w.split(/\s/)[0])) ? words.slice(i).join(" ") : "")).filter((t) => t !== ""); return [...tails, ...words]; }
const opaque = (words) => words.some((w) => w.includes("$") || w.startsWith(OVERFLOW));
const verbsOf = (words) => words.flatMap((w) => w.split(/[\s();|&"'<>:=+?-]+/)).map((w) => base(w));
function inputKind(input, kinds, cwd, depth) { const words = input.words;
if (input.remote) { if (!kinds.has("ssh-destructive")) return null; const remote = fedTexts(words).some((t) => remoteDestructive(t, input.escalated, depth + 1));
const unknown = opaque(words) && verbsOf(words).some((v) => v === "zfs" || (input.escalated && v === "rm")); return remote || unknown ? "ssh-destructive" : null; }
for (const text of fedTexts(words)) { const nested = firstKind(text, kinds, cwd, depth + 1); if (nested !== null) return nested; }
if (input.literal === true || !opaque(words)) return null; for (const verb of verbsOf(words)) { const kind = VERB_KINDS[verb]; if (kind !== undefined && kinds.has(kind)) return kind; } return null; }
function fedKind(entries, kinds, cwd, depth) { for (const input of fedInputs(entries)) { const kind = inputKind(input, kinds, cwd, depth); if (kind !== null) return kind; } return null; }
function remoteDestructive(remote, sudo, depth) { if (depth > MAX_DEPTH) return true; const entries = toEntries(remote); for (const { seg } of entries) {
const cmd = stripPrefix(seg); if (cmd.length === 0) continue; const name = base(cmd[0]);
const escalated = sudo || seg.some((t) => ["sudo", "doas"].includes(base(t)) && t !== cmd[0]);
if (name === "zfs" && cmd.slice(1).find((t) => !t.startsWith("-")) === "destroy") return true; if (name === "rm" && escalated) return true;
const inner = innerCommand(name, cmd.slice(1));
if (inner !== null && remoteDestructive(inner, escalated || name === "su", depth + 1)) return true;
if (name === "find") { const execs = findExecCommands(cmd.slice(1)); if (execs.some((e) => remoteDestructive(e.map(shellQuote).join(" "), escalated, depth + 1))) return true; } }
const esc = sudo || entries.some((e) => e.seg.some((t) => ["sudo", "doas", "su"].includes(base(t))));
for (const { words } of fedInputs(entries)) { if (fedTexts(words).some((t) => remoteDestructive(t, esc, depth + 1))) return true;
if (opaque(words) && verbsOf(words).some((v) => v === "zfs" || (esc && v === "rm"))) return true; } return false; }
function matchSsh(args) { const { command, remoteCommands } = sshSplit(args); return [command.join(" "), ...remoteCommands].some((text) => remoteDestructive(text, false, 0)); }
function matchKinds(seg, kinds, cwd) { const cmd = stripPrefix(seg); if (cmd.length === 0) return null; const name = base(cmd[0]);
const args = cmd.slice(1); if (kinds.has("rm-root") && name === "rm" && matchRmRoot(args)) return "rm-root";
if (kinds.has("force-push-main") && name === "git" && matchForcePush(args, cwd)) return "force-push-main";
if (kinds.has("ssh-destructive") && name === "ssh" && matchSsh(args)) return "ssh-destructive"; return null; }
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
function findExecCommands(args) { const out = []; for (let i = 0; i < args.length; i++) { if (!FIND_EXEC.has(args[i])) continue; let end = i + 1;
while (end < args.length && args[end] !== ";" && args[end] !== "+") end++; out.push(args.slice(i + 1, end)); i = end; } return out; }
function segmentKind(seg, kinds, cwd, depth) { if (depth > MAX_DEPTH) return kinds.values().next().value || null;
const kind = matchKinds(seg, kinds, cwd); if (kind !== null) return kind; const cmd = stripPrefix(seg); if (cmd.length === 0) return null;
const name = base(cmd[0]); const inner = innerCommand(name, cmd.slice(1)); if (inner !== null) { const nested = firstKind(inner, kinds, cwd, depth + 1); if (nested !== null) return nested;
const sub = name === "eval" ? null : substitutionInput(inner); const fromSub = sub === null ? null : inputKind(sub, kinds, cwd, depth); if (fromSub !== null) return fromSub; }
if (name === "find") { for (const exec of findExecCommands(cmd.slice(1))) { const nested = segmentKind(exec, kinds, cwd, depth + 1); if (nested !== null) return nested; } } return null; }
const MAX_SCAN_WORK = 2000000; let scanWork = 0;
const PROGRAM_START = /(?:^|[\s/])(?:eval|(?:ba|z|da|k|a)?sh\s(?:[^"';&|]*\s)?-[A-Za-z]*c)\s/;
function closeParen(text, from) { let level = 1; let quote = ""; let end = from;
while (end < text.length && level > 0) { const c = text[end]; if (c === "\\") end++; else if (quote !== "") { if (c === quote) quote = ""; } else if (c === "'" || c === '"') quote = c; else if (c === "(") level++; else if (c === ")") level--; end++; }
scanWork += end - from; if (scanWork > MAX_SCAN_WORK) throw new Error("too much substitution text"); return level === 0 ? end - 1 : end; }
function programSubstitutions(command, anywhere) { const out = []; const ctx = anywhere === true ? { index: 0 } : PROGRAM_START.exec(command); if (ctx === null) return out;
scanWork += command.length - ctx.index; if (scanWork > MAX_SCAN_WORK) throw new Error("too much substitution text");
let dollar = command.indexOf("$(", ctx.index); let tick = command.indexOf("\x60", ctx.index);
for (let seen = 0; seen < 32 && (dollar >= 0 || tick >= 0); seen++) {
if (dollar >= 0 && (tick < 0 || dollar < tick)) { const end = closeParen(command, dollar + 2); out.push(command.slice(dollar + 2, end)); const next = end + 1;
dollar = command.indexOf("$(", next); if (tick >= 0 && tick < next) tick = command.indexOf("\x60", next); }
else { const end = command.indexOf("\x60", tick + 1); out.push(command.slice(tick + 1, end < 0 ? command.length : end)); const next = end < 0 ? command.length : end + 1;
tick = command.indexOf("\x60", next); if (dollar >= 0 && dollar < next) dollar = command.indexOf("$(", next); } }
if (dollar >= 0 || tick >= 0) throw new Error("too many substitutions"); return out; }
function substitutionsOf(text) { const out = []; scanWork += text.length; if (scanWork > MAX_SCAN_WORK) throw new Error("too much substitution text"); let double = false;
for (let i = 0; i < text.length; i++) { const c = text[i]; if (c === "\\") i++;
else if (c === "'" && !double) { const end = text.indexOf("'", i + 1); if (end < 0) break; i = end; } else if (c === '"') double = !double;
else if (c === "$" && text[i + 1] === "{") { let end = i + 2; for (let depth = 1; end < text.length; end++) { if (text[end] === "{" && text[end - 1] === "$") depth++; else if (text[end] === "}" && --depth === 0) break; }
scanWork += end - i; if (scanWork > MAX_SCAN_WORK) throw new Error("too much substitution text"); const word = /^\w+:?[-=+]([\s\S]*)$/.exec(text.slice(i + 2, end)); if (word !== null) out.push({ body: defaultText(word[1]), at: i }); }
else if (c === "$" && text[i + 1] === "(") { if (out.length >= 128) throw new Error("too many substitutions"); const end = closeParen(text, i + 2); if (end >= text.length) throw new Error("unterminated substitution"); out.push({ body: text.slice(i + 2, end), at: i }); i = end; }
else if (c === "\x60") { if (out.length >= 128) throw new Error("too many substitutions"); let end = i + 1; while (end < text.length && text[end] !== "\x60") end += text[end] === "\\" ? 2 : 1;
out.push({ body: text.slice(i + 1, end).replace(/\\\x60/g, "\x60"), at: i }); i = end; } } return out; }
function defaultText(text) { return text.replace(/\$\([^)]*\)|\x60[^\x60]*\x60/g, " x "); }
const HEREDOC_OP = /^<<(-?)[ \t]*(?:(['"])([A-Za-z_]\w*)\2|(\\?)([A-Za-z_]\w*))(?=[\s;&|<>()]|$)/;
function heredocEnd(text, from, doc) { for (let line = from; line < text.length; ) { let start = line; if (doc.tabs) while (text[start] === "\t") start++;
const after = start + doc.word.length; const next = text[after]; const ends = next === undefined || next === "\n" || (next === ")" && doc.inSubstitution);
if (ends && text.startsWith(doc.word, start)) return { line, after }; const newline = text.indexOf("\n", line); if (newline < 0) return null; line = newline + 1; } return null; }
function startsComment(text, at) { return at === 0 || /[\s;&|()]/.test(text[at - 1]); }
function stripQuotedHeredocs(text) { let out = ""; const stack = []; const pending = []; let i = 0;
while (i < text.length) { const c = text[i]; const top = stack[stack.length - 1];
if (top === '"') { if (c === "\\") { out += text.slice(i, i + 2); i += 2; continue; } if (c === '"') stack.pop(); else if (c === "\x60") stack.push(c);
else if (c === "$" && text[i + 1] === "(") { stack.push(")"); out += "$("; i += 2; continue; } out += c; i++; continue; }
if (c === "\\") { out += text.slice(i, i + 2); i += 2; continue; }
if (c === "'" || (c === "$" && text[i + 1] === "'")) { const open = c === "'" ? i : i + 1; let end = open + 1; while (end < text.length && text[end] !== "'") end += c === "$" && text[end] === "\\" ? 2 : 1;
if (end >= text.length) return out + text.slice(i); out += text.slice(i, end + 1); i = end + 1; continue; }
if (c === "#" && startsComment(text, i)) { const newline = text.indexOf("\n", i); const end = newline < 0 ? text.length : newline; out += text.slice(i, end); i = end; continue; }
if (c === "<" && text.startsWith("<<<", i)) { out += "<<<"; i += 3; continue; }
if (c === "<" && text[i + 1] === "<") { const op = HEREDOC_OP.exec(text.slice(i)); if (op === null || stack.includes("\x60")) return out + text.slice(i);
pending.push({ word: op[3] !== undefined ? op[3] : op[5], literal: op[2] !== undefined || op[4] === "\\", tabs: op[1] === "-", inSubstitution: stack.includes(")") }); out += op[0]; i += op[0].length; continue; }
if (c === "\n" && pending.length > 0) { out += c; i++; for (let doc = pending.shift(); doc !== undefined; doc = pending.shift()) { const end = heredocEnd(text, i, doc); if (end === null) return out + text.slice(i);
out += text.slice(doc.literal ? end.line : i, end.after); i = end.after; if (pending.length > 0) { if (text[i] !== "\n") return out + text.slice(i); out += "\n"; i++; } } continue; }
if (c === '"') stack.push(c); else if (c === "\x60") { if (top === "\x60") stack.pop(); else stack.push(c); }
else if (c === "$" && text[i + 1] === "(") { stack.push(")"); out += "$("; i += 2; continue; } else if (c === "(") stack.push(c); else if (c === ")" && (top === ")" || top === "(")) stack.pop();
out += c; i++; } return out; }
const SSH_BEFORE = /(?:^|[\s;&|(/])ssh\s/;
function substitutionKind(command, kinds, cwd, depth) { if (!/\$[({]|\x60/.test(command)) return null; const prepared = prepare(stripQuotedHeredocs(command));
for (const { body, at } of substitutionsOf(prepared)) { const nested = firstKind(body, kinds, cwd, depth + 1); if (nested !== null) return nested;
if (!kinds.has("ssh-destructive") || !SSH_BEFORE.test(prepared.slice(0, at))) continue; const input = substitutionInput("$(" + body + ")");
const remote = input === null ? null : inputKind({ ...input, remote: true }, kinds, cwd, depth); if (remote !== null) return remote; } return null; }
function firstKind(command, kinds, cwd, depth) { if (depth > MAX_DEPTH) return kinds.values().next().value || null;
const bodies = programSubstitutions(command, false); for (let n = 0; n < bodies.length; n++) { if (n >= 32) throw new Error("too many substitutions"); const body = bodies[n]; bodies.push(...programSubstitutions(body, true)); const sub = substitutionInput("$(" + body + ")"); const found = sub === null ? null : inputKind(sub, kinds, cwd, depth); if (found !== null) return found; } const entries = toEntries(command); for (const { seg } of entries) {
const kind = segmentKind(seg, kinds, cwd, depth); if (kind !== null) return kind; } const fed = fedKind(entries, kinds, cwd, depth); return fed !== null ? fed : substitutionKind(command, kinds, cwd, depth); }
function overLimit(command) { if (command.length > MAX_COMMAND_LENGTH) return "more than " + MAX_COMMAND_LENGTH + " characters";
const m = command.match(/[^\s;&|()]+/g); const words = m === null ? 0 : m.length; return words > MAX_WORDS ? "more than " + MAX_WORDS + " words" : null; }
export function matchFloor(command, cwd) { if (FLOOR.length === 0 || command.trim() === "") return null; paramWork = 0; scanWork = 0; const byKind = new Map();
for (const rule of FLOOR) if (!byKind.has(rule.kind)) byKind.set(rule.kind, rule);
const refuse = (why) => ({ ruleId: FLOOR[0].id, message: "Blocked by the deny floor (" + FLOOR[0].id + "): the command " + why + ", so it cannot be checked. Split it into smaller commands." });
const limit = overLimit(command); if (limit !== null) return refuse("has " + limit);
let kind; try { kind = firstKind(command, new Set(byKind.keys()), cwd, 0); } catch (err) { return refuse("could not be parsed"); }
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
