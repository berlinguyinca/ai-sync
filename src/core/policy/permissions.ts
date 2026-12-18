import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { parse } from "shell-quote";
import type { FloorRule, Permissions } from "./schema.js";
import { OVERFLOW, prepare } from "./shell-prepare.js";

/**
 * Deny-floor matcher and union allow model.
 * See docs/specs/2026-11-30-cross-harness-policy-design.md (§Hard-deny floor).
 *
 * One matcher reused by every hook and renderer. The floor always beats the allow list.
 * A miss is a security failure, so ambiguity resolves toward blocking where the command
 * shape is clearly destructive, and toward allowing where it cannot be a floor command.
 */

export interface FloorHit {
	ruleId: string;
	message: string;
}

export interface MatchOptions {
	/** Directory used to resolve the current branch for a force push with no refspec. */
	cwd?: string;
}

type Segment = string[];

const MAX_DEPTH = 4;
const KEYWORDS = new Set(["{", "}", "!", "then", "do", "else", "elif", "if", "while", "until"]);
const PROTECTED_BRANCHES = new Set(["main", "master"]);

const base = (tok: string): string => path.posix.basename(tok);

/** A command segment with the operator text that preceded it (`|`, `<<<`, `;`, ...). */
interface Entry {
	seg: Segment;
	op: string;
}

/** Tokenize into command segments split on `;`, `&&`, `||`, `|`, `&`, subshells and newlines. */
function toEntries(command: string): Entry[] {
	let open = false;
	const prepared = prepare(command)
		.replace(/\r?\n/g, " ; ")
		.replace(/`/g, () => {
			open = !open;
			return open ? " $( " : " ) ";
		});
	const parsed = parse(prepared, (key) => `$${key}`);
	const entries: Entry[] = [];
	let cur: Segment = [];
	let pending = "";
	const flush = (): void => {
		if (cur.length > 0) {
			entries.push({ seg: cur, op: pending });
			pending = "";
		}
		cur = [];
	};
	for (const t of parsed) {
		if (typeof t === "string") cur.push(t);
		else if (!("op" in t)) continue;
		else if (t.op === "glob") cur.push(t.pattern);
		else {
			flush();
			pending += t.op;
		}
	}
	flush();
	return entries;
}

const toSegments = (command: string): Segment[] => toEntries(command).map((e) => e.seg);

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Wrapper options that consume the following token (`--opt=value` is one token and needs no entry). */
const WRAPPER_ARG_OPTS: Record<string, Set<string>> = {
	sudo: new Set([
		"-u",
		"-g",
		"-h",
		"-p",
		"-C",
		"-D",
		"-R",
		"-T",
		"-r",
		"-t",
		"-U",
		"--user",
		"--group",
		"--host",
		"--prompt",
		"--close-from",
		"--chdir",
		"--chroot",
		"--role",
		"--type",
		"--other-user",
		"--command-timeout",
	]),
	doas: new Set(["-u", "-C"]),
	exec: new Set(["-a"]),
	env: new Set(["-u", "-C", "-S", "-a", "-P", "--unset", "--chdir", "--argv0"]),
	nice: new Set(["-n", "--adjustment"]),
	timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
	xargs: new Set([
		"-n",
		"-I",
		"-P",
		"-L",
		"-s",
		"-d",
		"-E",
		"-a",
		"--max-args",
		"--max-procs",
		"--max-chars",
		"--delimiter",
		"--arg-file",
		"--process-slot-var",
	]),
	stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
	ionice: new Set([
		"-c",
		"-n",
		"-p",
		"-P",
		"-u",
		"--class",
		"--classdata",
		"--pid",
		"--pgid",
		"--uid",
	]),
	watch: new Set(["-n", "--interval"]),
	flock: new Set(["-w", "-E", "--timeout", "--wait", "--conflict-exit-code"]),
	strace: new Set([
		"-o",
		"-e",
		"-p",
		"-s",
		"-u",
		"-E",
		"-a",
		"-b",
		"-I",
		"-P",
		"-S",
		"-O",
		"-X",
		"-U",
		"--syscall-limit",
		"--output",
		"--trace",
		"--abbrev",
		"--env",
		"--user",
		"--string-limit",
		"--signal",
		"--status",
		"--inject",
		"--fault",
		"--trace-path",
		"--summary-sort-by",
		"--columns",
		"--attach",
		"--raw",
		"--verbose",
		"--read",
		"--write",
	]),
	pkexec: new Set(["-u", "--user"]),
	runuser: new Set([
		"-u",
		"-g",
		"-G",
		"-s",
		"-w",
		"--user",
		"--group",
		"--supp-group",
		"--shell",
		"--whitelist-environment",
	]),
};
/** Wrappers whose first positional argument is not the wrapped command. */
const WRAPPER_POSITIONALS: Record<string, number> = { timeout: 1 };
/** Wrappers that can run a `-c` / `--command` string through a shell. */
const COMMAND_STRING_WRAPPERS = new Set(["flock", "runuser"]);
const WRAPPERS = new Set([
	"sudo",
	"doas",
	"env",
	"command",
	"nohup",
	"nice",
	"time",
	"exec",
	"builtin",
	"timeout",
	"xargs",
	"busybox",
	"setsid",
	"stdbuf",
	"ionice",
	"watch",
	"flock",
	"strace",
	"pkexec",
	"runuser",
]);

/** A short-option cluster whose last letter takes the next token (`-nu root`, `-fo out`). */
function clusterTakesNext(opt: string, withArg: Set<string>): boolean {
	if (!/^-[A-Za-z0-9]{2,}$/.test(opt)) return false;
	for (let k = 1; k < opt.length; k++) {
		if (withArg.has(`-${opt[k]}`)) return k === opt.length - 1;
	}
	return false;
}

/** The shell string a `-c` / `--command[=]` option carries, with the tokens it consumed. */
function commandString(
	tok: string,
	following: string | undefined,
): { value: string; used: number } | null {
	if (
		tok === "-c" ||
		tok === "--command" ||
		tok === "--session-command" ||
		/^-[A-Za-z]+c$/.test(tok)
	) {
		return following === undefined ? null : { value: following, used: 2 };
	}
	if (tok.startsWith("--command=")) return { value: tok.slice(10), used: 1 };
	if (tok.startsWith("--session-command=")) return { value: tok.slice(18), used: 1 };
	const attached = /^-c([\s\S]+)$/.exec(tok);
	return attached === null ? null : { value: attached[1] as string, used: 1 };
}

/** `env -S` / `--split-string`: the string is re-split into a command, so the wrapped command hides in it. */
function envSplitString(
	tok: string,
	following: string | undefined,
): { value: string; used: number } | null {
	if (tok === "--split-string")
		return following === undefined ? null : { value: following, used: 2 };
	if (tok.startsWith("--split-string=")) return { value: tok.slice(15), used: 1 };
	if (/^-[A-Za-z]*S$/.test(tok))
		return following === undefined ? null : { value: following, used: 2 };
	const attached = /^-[A-Za-z]*S([\s\S]+)$/.exec(tok);
	return attached === null ? null : { value: attached[1] as string, used: 1 };
}

/** Single-quote one word so a later re-parse sees it as exactly one argument. */
function shellQuote(word: string): string {
	return `'${word.replace(/'/g, "'\\''")}'`;
}

/** The replacement string `xargs -I R` / `-i[R]` / `--replace[=R]` declares, or null. */
function xargsReplace(tok: string, following: string | undefined): string | null {
	if (tok === "--replace") return "{}";
	if (tok.startsWith("--replace=")) return tok.slice(10) || "{}";
	const upper = /^-[A-Za-z0-9]*I([\s\S]*)$/.exec(tok);
	if (upper !== null) return (upper[1] as string) || (following ?? null);
	const lower = /^-[A-Za-z0-9]*i([\s\S]*)$/.exec(tok);
	return lower === null ? null : (lower[1] as string) || "{}";
}

/** Does shell text run the replacement string as a program (`{}`, `eval {}`, `sh -c '{}'`, `echo {} | sh`)? */
function runsReplacement(text: string, replace: string): boolean {
	const entries = toEntries(text);
	const assigned = entries.some((e) =>
		e.seg.some((t) => ASSIGNMENT_RE.test(t) && t.includes(replace)),
	);
	if (assigned && runsExpansion(text)) return true;
	return entries.some((e, k) => {
		const cmd = stripPrefix(e.seg);
		if (cmd.length === 0) return false;
		if ((cmd[0] as string).includes(replace)) return true;
		const inner = innerCommand(base(cmd[0] as string), cmd.slice(1));
		if (inner !== null && inner !== text && runsReplacement(inner, replace)) return true;
		const fed = entries[k - 1];
		return (
			fed !== undefined &&
			isPipe(e.op) &&
			readsStdin(cmd) &&
			fed.seg.some((w) => w.includes(replace))
		);
	});
}

/** `xargs -I{} sh -c '{}'` runs each input line as shell text: it is a bare shell reading stdin. */
function xargsShell(rest: Segment, replace: string | null): Segment {
	if (replace === null || rest.length === 0) return rest;
	const name = base(rest[0] as string);
	if (name === "ssh") {
		const { command } = sshSplit(rest.slice(1));
		const runs = command.length > 0 && runsReplacement(command.join(" "), replace);
		return runs ? rest.slice(0, rest.length - command.length) : rest;
	}
	const text = innerCommand(name, rest.slice(1));
	if (text === null || !runsReplacement(text, replace)) return rest;
	return [SHELLS.has(name) ? (rest[0] as string) : "sh"];
}

/** Drop leading assignments, keywords and wrappers (sudo, env, command, ...). */
function stripPrefix(seg: Segment): Segment {
	let i = 0;
	let replace: string | null = null;
	while (i < seg.length) {
		const tok = seg[i] as string;
		if (KEYWORDS.has(tok) || ASSIGNMENT_RE.test(tok)) {
			i++;
			continue;
		}
		const name = base(tok);
		if (!WRAPPERS.has(name)) break;
		i++;
		const withArg = WRAPPER_ARG_OPTS[name] ?? new Set<string>();
		let lead = name === "runuser" || name === "flock" ? 1 : 0;
		let userGiven = false;
		let execForm = false;
		while (i < seg.length) {
			const next = seg[i] as string;
			const split = name === "env" ? envSplitString(next, seg[i + 1]) : null;
			if (split !== null) {
				const rest = seg.slice(i + split.used).map(shellQuote);
				return stripPrefix([
					"sh",
					"-c",
					["env", (split.value.split("\\c")[0] as string).replace(/\\_/g, " "), ...rest].join(" "),
				]);
			}
			const cmdStr = COMMAND_STRING_WRAPPERS.has(name) ? commandString(next, seg[i + 1]) : null;
			if (cmdStr !== null) {
				return stripPrefix(["sh", "-c", cmdStr.value, ...seg.slice(i + cmdStr.used)]);
			}
			if (next === "--") {
				i++;
				if (lead > 0 && !userGiven) {
					lead--;
					i++;
					continue;
				}
				break;
			}
			if ((name === "runuser" || name === "env") && next === "-") i++;
			else if (next.startsWith("-") && next.length > 1) {
				if (name === "runuser" && (/^--user(=|$)/.test(next) || /^-[A-Za-z]*u/.test(next))) {
					userGiven = true;
				}
				if (name === "watch" && (next === "-x" || next === "--exec")) execForm = true;
				if (name === "xargs") replace = xargsReplace(next, seg[i + 1]) ?? replace;
				i += withArg.has(next) || clusterTakesNext(next, withArg) ? 2 : 1;
			} else if (name === "env" && ASSIGNMENT_RE.test(next)) i++;
			else if (lead > 0 && !userGiven) {
				lead--;
				i++;
			} else break;
		}
		if (name === "watch" && !execForm && i < seg.length) {
			return stripPrefix(["sh", "-c", seg.slice(i).join(" ")]);
		}
		i += Math.min(WRAPPER_POSITIONALS[name] ?? 0, Math.max(0, seg.length - i));
	}
	return xargsShell(seg.slice(i), replace);
}

function normalizeTarget(arg: string): string {
	let t = arg.replace(/\/+/g, "/");
	for (;;) {
		const next = t.replace(/\/(\.|\*)?$/, "");
		if (next === t) break;
		t = next;
	}
	return t;
}

/** Collapse `.` and `..`; stepping out of `~` or `$HOME` yields `/` (an ancestor: fail closed). */
function resolveDots(raw: string): string {
	const stack: string[] = [];
	for (const seg of raw.split("/")) {
		if (seg === "" || seg === ".") continue;
		const top = stack[stack.length - 1];
		if (seg !== "..") stack.push(seg);
		else if (top === "~" || top === "$HOME") return "/";
		else if (top !== undefined && top !== "..") stack.pop();
		else if (!raw.startsWith("/")) stack.push("..");
	}
	return (raw.startsWith("/") ? "/" : "") + stack.join("/");
}

/** `/proc/<pid>[/task/<tid>]/root` is the filesystem root of that process. */
const PROC_ROOT = /^\/proc\/(?:self|thread-self|[0-9]+)(?:\/task\/[0-9]+)?\/root(?=\/|\$|$)/;

/** Drop `.` segments of a /proc path, strip any process-root prefix, and unwrap `/$HOME`. */
function stripProcRoot(raw: string): string {
	let t = raw.startsWith("/proc/") ? raw.replace(/\/\.(?=\/|$)/g, "") : raw;
	while (PROC_ROOT.test(t)) t = t.replace(PROC_ROOT, "") || "/";
	return t.startsWith("/$HOME") && (t.length === 6 || t[6] === "/") ? t.slice(1) : t;
}

function isRootOrHome(arg: string): boolean {
	if (arg.startsWith(OVERFLOW)) return true;
	let raw = stripProcRoot(arg.replace(/\/+/g, "/"));
	if (raw.split("/").includes("..")) {
		raw = stripProcRoot(resolveDots(raw));
		if (raw === "") return false;
	}
	if (raw === "/" || /^\/(\.|\*|\.\/\*)?$/.test(raw) || /^\/[*?[]/.test(raw)) return true;
	const t = normalizeTarget(raw);
	if (t === "" || t === "~" || t === "$HOME") return true;
	const home = process.env.HOME;
	return home !== undefined && home !== "/" && home !== "" && t === normalizeTarget(home);
}

function isRecursiveFlag(tok: string): boolean {
	if (tok === "--recursive") return true;
	return /^-[A-Za-z]+$/.test(tok) && /[rR]/.test(tok);
}

function matchRmRoot(args: string[]): boolean {
	let recursive = false;
	const targets: string[] = [];
	let endOpts = false;
	for (const a of args) {
		if (!endOpts && a === "--") endOpts = true;
		else if (!endOpts && a.startsWith("-") && a.length > 1) recursive ||= isRecursiveFlag(a);
		else targets.push(a);
	}
	return recursive && targets.some(isRootOrHome);
}

const GIT_GLOBAL_WITH_ARG = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--exec-path",
]);
const PUSH_LONG_WITH_ARG = ["push-option", "repo", "receive-pack", "exec"];
const PUSH_LONG_FORCING = ["force", "force-with-lease", "force-if-includes", "delete", "mirror"];

/** Long option name when `a` is an unambiguous-or-not abbreviation of one of `names` (git accepts prefixes). */
function abbrevOf(a: string, names: string[]): boolean {
	const name = a.slice(2).split("=")[0] as string;
	return name.length > 0 && names.some((n) => n.startsWith(name));
}

/** Can the destination of `ref` (a glob counts) be a protected branch? */
function destProtected(ref: string): boolean {
	const dst = refDestination(ref)
		.replace(/^(refs\/)?heads\//, "")
		.replace(/[*?]*\*[*?]*/g, "*");
	if (PROTECTED_BRANCHES.has(dst)) return true;
	if (!/[*?[]/.test(dst)) return false;
	const pattern = dst
		.split(/(\[[^\]]*\]?|\*|\?)/)
		.map((t) =>
			t === "*" ? ".*" : t[0] === "?" || t[0] === "[" ? "." : t.replace(/[.+^(){}|\\$]/g, "\\$&"),
		)
		.join("");
	const re = new RegExp("^" + pattern + "$");
	return [...PROTECTED_BRANCHES].some((b) => re.test(b) || re.test("refs/heads/" + b));
}

function refDestination(ref: string): string {
	const stripped = ref.replace(/^\+/, "");
	const dst = stripped.includes(":") ? (stripped.split(":").pop() as string) : stripped;
	return dst.replace(/^refs\/heads\//, "");
}

function currentBranch(cwd: string | undefined): string | null {
	try {
		const out = execFileSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
		});
		return out.trim() || null;
	} catch {
		return null;
	}
}

function matchForcePush(args: string[], opts: MatchOptions): boolean {
	let i = 0;
	while (i < args.length && (args[i] as string).startsWith("-")) {
		i += GIT_GLOBAL_WITH_ARG.has(args[i] as string) ? 2 : 1;
	}
	if (args[i] !== "push") return false;
	let force = false;
	let allRefs = false;
	let repoOpt = false;
	const positional: string[] = [];
	let endOpts = false;
	for (let j = i + 1; j < args.length; j++) {
		const a = args[j] as string;
		if (!endOpts && a === "--") endOpts = true;
		else if (!endOpts && a === "-o") j++;
		else if (!endOpts && a.startsWith("--")) {
			if (abbrevOf(a, PUSH_LONG_FORCING)) force = true;
			if (abbrevOf(a, ["all", "mirror"])) allRefs = true;
			if (abbrevOf(a, ["repo"])) repoOpt = true;
			if (!a.includes("=") && abbrevOf(a, PUSH_LONG_WITH_ARG)) j++;
		} else if (!endOpts && a.startsWith("-") && a.length > 1) {
			if (/^-[^o]*[fd]/.test(a)) force = true;
		} else positional.push(a);
	}
	const refspecs = repoOpt ? positional : positional.slice(1);
	if (refspecs.some((r) => (r.startsWith("+") || /^:/.test(r)) && destProtected(r))) return true;
	if (!force) return false;
	if (refspecs.some(destProtected)) return true;
	if (refspecs.some((r) => /[$()]/.test(r) || r.startsWith(OVERFLOW))) return true;
	const dsts = refspecs.map(refDestination);
	if (dsts.some((d) => d === "HEAD" || d === "@")) {
		const branch = currentBranch(opts.cwd);
		return branch !== null && PROTECTED_BRANCHES.has(branch);
	}
	if (refspecs.length > 0) return false;
	if (allRefs) return true;
	const branch = currentBranch(opts.cwd);
	return branch !== null && PROTECTED_BRANCHES.has(branch);
}

/** Does a remote command (text after the ssh host) run `zfs destroy` or `sudo rm`? */
function remoteDestructive(remote: string, sudo = false, depth = 0): boolean {
	if (depth > MAX_DEPTH) return true;
	const entries = toEntries(remote);
	for (const { seg } of entries) {
		const cmd = stripPrefix(seg);
		if (cmd.length === 0) continue;
		const name = base(cmd[0] as string);
		const escalated = sudo || seg.some((t) => ["sudo", "doas"].includes(base(t)) && t !== cmd[0]);
		if (name === "zfs" && cmd.slice(1).find((t) => !t.startsWith("-")) === "destroy") return true;
		if (name === "rm" && escalated) return true;
		const inner = innerCommand(name, cmd.slice(1));
		if (inner !== null && remoteDestructive(inner, escalated || name === "su", depth + 1))
			return true;
		if (name === "find") {
			const execs = findExecCommands(cmd.slice(1));
			if (execs.some((e) => remoteDestructive(e.map(shellQuote).join(" "), escalated, depth + 1))) {
				return true;
			}
		}
	}
	const escalated =
		sudo || entries.some((e) => e.seg.some((t) => ["sudo", "doas", "su"].includes(base(t))));
	for (const { words } of fedInputs(entries)) {
		if (fedTexts(words).some((t) => remoteDestructive(t, escalated, depth + 1))) return true;
		if (opaque(words) && verbsOf(words).some((v) => v === "zfs" || (escalated && v === "rm"))) {
			return true;
		}
	}
	return false;
}

/** ssh option letters that take a value (the rest of a cluster, else the next word). */
const SSH_VALUE_LETTERS = "pilFJLRDbcEeImOSWwBQo";

const REMOTE_COMMAND_OPTION = /^\s*RemoteCommand\s*(?:=\s*|\s+)([\s\S]*)$/i;

/** ssh config parsing strips one layer of double quotes around an option value. */
const unquoteConfig = (v: string): string =>
	/^"[\s\S]*"$/.test(v.trim()) ? v.trim().slice(1, -1) : v;

/**
 * Split ssh args into the remote command words (after the host) and any `-o RemoteCommand=` values.
 * ssh keeps parsing options after the host, so options there are consumed too.
 */
function sshSplit(args: string[]): { command: string[]; remoteCommands: string[] } {
	const remoteCommands: string[] = [];
	let hostSeen = false;
	let i = 0;
	while (i < args.length) {
		const arg = args[i] as string;
		if (arg === "--") {
			i++;
			if (!hostSeen) {
				hostSeen = true;
				i++;
			}
			break;
		}
		if (!arg.startsWith("-") || arg === "-") {
			if (hostSeen) break;
			hostSeen = true;
			i++;
			continue;
		}
		i++;
		for (let k = 1; k < arg.length; k++) {
			const letter = arg[k] as string;
			if (!SSH_VALUE_LETTERS.includes(letter)) continue;
			const value = k + 1 < arg.length ? arg.slice(k + 1) : (args[i++] ?? "");
			if (letter === "o") {
				const match = REMOTE_COMMAND_OPTION.exec(value);
				if (match !== null) remoteCommands.push(unquoteConfig(match[1] as string));
			}
			break;
		}
	}
	return { command: args.slice(i), remoteCommands };
}

function matchSsh(args: string[]): boolean {
	const { command, remoteCommands } = sshSplit(args);
	return [command.join(" "), ...remoteCommands].some((text) => remoteDestructive(text));
}

const SHELLS = new Set([
	"sh",
	"bash",
	"zsh",
	"dash",
	"ksh",
	"ash",
	"mksh",
	"rbash",
	"yash",
	"fish",
	"csh",
	"tcsh",
	"ksh93",
	"oksh",
	"pdksh",
	"posh",
	"rksh",
	"rzsh",
]);
/** Shell options that consume the next token. */
const SHELL_OPT_ARG = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

/** Tokens a shell option (or a short cluster holding `o` / `O`) takes after itself. */
function optArgCount(a: string): number {
	if (SHELL_OPT_ARG.has(a)) return 1;
	return /^[-+][A-Za-z]{2,}$/.test(a) ? (a.match(/[oO]/g) ?? []).length : 0;
}

/** Index of the first operand at or after `from`: options (and a `--`) before it are skipped. */
function operandIndex(args: string[], from: number): number {
	let j = from;
	while (j < args.length) {
		const a = args[j] as string;
		if (a === "--") {
			j++;
			break;
		}
		if (!/^[-+]./.test(a)) break;
		j += 1 + optArgCount(a);
	}
	return j < args.length ? j : -1;
}

/** How many command strings option `a` introduces (fish also takes `-C` / `--init-command`). */
function commandFlags(name: string, a: string): number {
	if (name !== "fish") return /^-[A-Za-z]*c[A-Za-z]*$/.test(a) ? 1 : 0;
	if (a === "--command" || a === "--init-command") return 1;
	return /^-[A-Za-z]*[cC][A-Za-z]*$/.test(a) ? (a.match(/[cC]/g) ?? []).length : 0;
}

/** Command strings a shell runs through `-c` (fish also `-C` / `--init-command`). */
function shellCommandStrings(name: string, args: string[]): string[] {
	const out: string[] = [];
	const fish = name === "fish";
	for (let i = 0; i < args.length; i++) {
		const a = args[i] as string;
		const long = fish ? /^--(?:command|init-command)=([\s\S]*)$/.exec(a) : null;
		if (long !== null) out.push(long[1] as string);
		const attached = fish ? /^-[cC]([^A-Za-z-][\s\S]*|[\s\S]*\s[\s\S]*)$/.exec(a) : null;
		if (attached !== null) out.push(attached[1] as string);
		const flags = commandFlags(name, a);
		let from = i + 1 + optArgCount(a);
		for (let n = 0; n < flags; n++) {
			const at = operandIndex(args, from);
			if (at < 0) break;
			out.push(args[at] as string);
			from = at + 1;
		}
		if (flags > 0 && !fish) break;
		if (flags > 0) i = from - 1;
	}
	return out;
}

function innerCommand(name: string, args: string[]): string | null {
	if (name === "eval") return args.join(" ");
	if (name === "su" || name === "script") {
		for (let i = 0; i < args.length; i++) {
			const found = commandString(args[i] as string, args[i + 1]);
			if (found !== null) return found.value;
		}
		return null;
	}
	if (name === "sg") {
		const g = args.findIndex((a) => !a.startsWith("-"));
		if (g < 0) return null;
		const rest = args.slice(g + 1);
		const text = (rest[0] === "-c" ? rest.slice(1) : rest).join(" ");
		return text === "" ? null : text;
	}
	if (!SHELLS.has(name)) return null;
	const strings = shellCommandStrings(name, args);
	return strings.length > 0 ? strings.join(" ; ") : null;
}

/** A path that is this process's own stdin (`/proc/<pid>[/task/<tid>]/fd/0`). */
const STDIN_PATH =
	/^\/(dev\/(stdin|fd\/0+)|proc\/(self|thread-self|\d+|\$\$|\$\{?\w+\}?)(\/task\/(\d+|\$\$|\$\{?\w+\}?))?\/fd\/0+)$/;
/** Dot segments are resolved first: `/dev/../dev/stdin` is `/dev/stdin`. */
const isStdinPath = (a: string): boolean => STDIN_PATH.test(a.startsWith("/") ? resolveDots(a) : a);

/** Does this command read its program from stdin (no `-c`, no script file, or `-s` / `-`)? */
function readsStdin(cmd: Segment): boolean {
	const name = base(cmd[0] as string);
	const args = cmd.slice(1);
	const inner = innerCommand(name, args);
	if (name === "su" || name === "sg") return inner === null || innerReadsStdin(inner);
	const sourced = name === "source" || name === ".";
	if (!(SHELLS.has(name) || sourced)) return false;
	if (inner !== null) return innerReadsStdin(inner);
	for (let i = 0; i < args.length; i++) {
		const a = args[i] as string;
		if (a === "--") {
			const script = args[i + 1];
			return script === undefined || isStdinPath(script) || args.slice(0, i).some(isStdinFlag);
		}
		if (isStdinFlag(a) || isStdinPath(a)) return true;
		if (/^[-+]./.test(a)) i += optArgCount(a);
		else return false;
	}
	return true;
}

const STDIN_READERS = new Set(["cat", "tac", "head", "tail", "dd"]);
/** Filters that pass their stdin on (their output is the input, edited). */
const STDIN_FILTERS = new Set([
	"sed",
	"tr",
	"grep",
	"egrep",
	"fgrep",
	"awk",
	"gawk",
	"cut",
	"sort",
	"uniq",
	"rev",
	"fold",
	"nl",
	"tee",
	"base64",
	"xxd",
	"paste",
	"fmt",
]);

/** Does this command copy its own stdin (`cat`, `head -n 1 -`, `dd if=/dev/stdin`)? */
function copiesStdin(seg: Segment): boolean {
	const cmd = stripPrefix(seg);
	const name = cmd.length === 0 ? "" : base(cmd[0] as string);
	if (STDIN_FILTERS.has(name)) return true;
	if (!STDIN_READERS.has(name)) return false;
	return cmd.slice(1).every((a) => {
		if (name === "dd") return !a.startsWith("if=") || isStdinPath(a.slice(3));
		return a === "-" || a.startsWith("-") || /^\+?\d+$/.test(a) || isStdinPath(a);
	});
}

/** Does shell text hold a `$(...)` / backtick substitution that copies stdin (`$(cat)`)? */
function substitutionCopiesStdin(text: string): boolean {
	if (!/\$\(|`/.test(text)) return false;
	const redirect = /(?:\$\(|`)\s*<\s*["']?([^\s)`"']+)/.exec(text);
	if (redirect !== null && isStdinPath(redirect[1] as string)) return true;
	return toEntries(text).some((e) => copiesStdin(e.seg));
}

/** A `-c` / `su -c` string that is itself a stdin-reading shell (`su -c sh`). */
function innerReadsStdin(inner: string): boolean {
	if (substitutionCopiesStdin(inner) || groupRunsStdin(toEntries(inner))) return true;
	const first = toSegments(inner)[0];
	const cmd = first === undefined ? [] : stripPrefix(first);
	return cmd.length > 0 ? readsStdin(cmd) : first !== undefined && loginShell(first);
}

const isStdinFlag = (a: string): boolean => a === "-" || /^-[A-Za-z]*s[A-Za-z]*$/.test(a);

/** Pipe operator, ignoring grouping parentheses around it. */
const isPipe = (op: string): boolean => /^\|&?$/.test(op.replace(/[()]/g, ""));

/** Floor kinds by the verb that can trigger them, for text that cannot be resolved. */
const VERB_KINDS: Record<string, string> = {
	rm: "rm-root",
	git: "force-push-main",
	ssh: "ssh-destructive",
};

/** A statement boundary: what precedes the segment is not part of a pipeline or substitution. */
const isBoundary = (op: string): boolean => /[;&]|\|\|/.test(op);

/** Text some command receives on stdin, and whether it goes to a remote shell (ssh). */
interface FedInput {
	words: string[];
	remote: boolean;
	escalated: boolean;
	/** Text only counts when it resolves to literal commands (eval of a substitution). */
	literal?: boolean;
}

/** Is this command an ssh whose remote side reads stdin (no remote command, or a shell)? */
function sshSink(cmd: Segment): { escalated: boolean } | null {
	if (base(cmd[0] as string) !== "ssh") return null;
	const args = cmd.slice(1);
	const { command, remoteCommands } = sshSplit(args);
	const text = command.length > 0 ? command.join(" ") : (remoteCommands[0] ?? "");
	if (text.trim() === "") return { escalated: false };
	const first = toSegments(text)[0];
	const inner = first === undefined ? [] : stripPrefix(first);
	const sink = inner.length === 0 ? first !== undefined && loginShell(first) : readsStdin(inner);
	if (!sink) return null;
	return { escalated: (first ?? []).some((t) => ["sudo", "doas", "su"].includes(base(t))) };
}

/** A bare `sudo -s` / `sudo -i` (stripPrefix leaves nothing): a login shell reading stdin. */
function loginShell(seg: Segment): boolean {
	const at = seg.findIndex((t) => ["sudo", "doas"].includes(base(t)));
	if (at < 0) return false;
	// Wrappers before it (`env sudo -s`, `timeout 5 sudo -s`) do not change what runs.
	if (at > 0 && stripPrefix([...seg.slice(0, at), "x"]).length !== 1) return false;
	return seg.slice(at).some((t) => /^-[A-Za-z]*[si]/.test(t) || t === "--login" || t === "--shell");
}

const count = (s: string, c: string): number => s.split(c).length - 1;

const COMPOUND_OPEN = new Set(["for", "while", "until", "if", "case", "select"]);
const COMPOUND_CLOSE = new Set(["done", "fi", "esac"]);
const COMPOUND_LEAD = new Set(["do", "then", "else", "elif", "!"]);

/** Net compound-command nesting a statement opens: `for` / `while` / `if` ... `done` / `fi`. */
function compoundDelta(seg: Segment): number {
	if (COMPOUND_CLOSE.has(seg[0] as string)) return 1;
	let i = 0;
	while (i < seg.length && COMPOUND_LEAD.has(seg[i] as string)) i++;
	return COMPOUND_OPEN.has(seg[i] as string) ? -1 : 0;
}

/** A command string with a `$(...)` or backtick substitution: the output it makes is the command. */
function substitutionInput(text: string): FedInput | null {
	if (!/\$\(|`/.test(text)) return null;
	const words = toEntries(text).flatMap((e) => e.seg);
	return { words, remote: false, escalated: false, literal: true };
}

/** Statements of the unquoted substitution (`$(...)` or backticks) that follows entry `k`, if any. */
function followingSubstitution(entries: Entry[], k: number): Segment[] | null {
	const next = entries[k + 1];
	if (next === undefined || !next.op.startsWith("(")) return null;
	const segs = [next.seg];
	let depth = count(next.op, "(") - count(next.op, ")");
	for (let j = k + 2; j < entries.length && depth > 0; j++) {
		const e = entries[j] as Entry;
		depth += count(e.op, "(") - count(e.op, ")");
		if (depth <= 0) break;
		segs.push(e.seg);
	}
	return segs;
}

/** Statements of the group or compound command that entry `k` opens (empty when it opens none). */
function groupBody(entries: Entry[], k: number): Entry[] {
	const first = entries[k] as Entry;
	let depth = count(first.op, "(") - count(first.op, ")") + (first.seg[0] === "{" ? 1 : 0);
	depth -= compoundDelta(first.seg);
	if (depth <= 0) return [];
	const body = [first];
	for (let m = k + 1; m < entries.length; m++) {
		const e = entries[m] as Entry;
		depth += count(e.op, "(") - count(e.op, ")");
		if (depth <= 0) break;
		body.push(e);
		depth += (e.seg[0] === "{" ? 1 : 0) - (e.seg[0] === "}" ? 1 : 0) - compoundDelta(e.seg);
		if (depth <= 0) break;
	}
	return body;
}

const LINE_READERS = new Set(["read", "mapfile", "readarray"]);

/** Does shell text start a statement with an expansion (`"$l"`, `$cmd -x`): a variable run as a program? */
function runsExpansion(text: string): boolean {
	return toSegments(text).some((seg) => {
		const cmd = stripPrefix(seg);
		return cmd.length > 0 && (cmd[0] as string).startsWith("$");
	});
}

/** Does this command run text held in a variable (`eval "$l"`, `sh -c "$l"`, `$l`)? */
function runsVariable(cmd: Segment): boolean {
	const name = base(cmd[0] as string);
	const inner = innerCommand(name, cmd.slice(1));
	if (inner !== null) return runsExpansion(inner);
	if (name === "ssh") {
		const { command, remoteCommands } = sshSplit(cmd.slice(1));
		return [command.join(" "), ...remoteCommands].some(
			(text) =>
				runsExpansion(text) ||
				toSegments(text).some((seg) => {
					const inner = stripPrefix(seg);
					return inner.length > 0 && runsVariable(inner);
				}),
		);
	}
	return (cmd[0] as string).startsWith("$");
}

/** Does this command run stdin as shell text (a shell reading stdin, `eval "$(cat)"`)? */
function runsStdin(cmd: Segment): boolean {
	if (base(cmd[0] as string) === "eval") return substitutionCopiesStdin(cmd.slice(1).join(" "));
	return readsStdin(cmd);
}

/** Does a group or loop that gets a pipe run what it reads (`while read l; do eval "$l"; done`)? */
function groupRunsStdin(body: Entry[]): boolean {
	const cmds = body.map((e) => stripPrefix(e.seg)).filter((c) => c.length > 0);
	if (cmds.some(runsStdin)) return true;
	const reads = cmds.some((c) => LINE_READERS.has(base(c[0] as string)) || copiesStdin(c));
	return reads && cmds.some(runsVariable);
}

/** Statements before entry `k` that feed it through a pipe (back to the start of its pipeline). */
function feederWords(entries: Entry[], k: number): string[] {
	const entry = entries[k] as Entry;
	let depth = count(entry.op, ")");
	const grouped = depth > 0 || entries[k - 1]?.seg[0] === "}";
	const words: string[] = [];
	for (let m = k - 1; m >= 0; m--) {
		const e = entries[m] as Entry;
		words.unshift(...e.seg);
		depth += count(e.op, ")") - count(e.op, "(");
		depth += (e.seg[0] === "}" ? 1 : 0) - (e.seg[0] === "{" ? 1 : 0);
		depth += compoundDelta(e.seg);
		if (grouped ? depth <= 0 : depth <= 0 && isBoundary(e.op)) {
			// A group that copies its input passes the pipe before it on (`echo x | { cat; } | sh`).
			const passes = entries.slice(m, k).some((g) => copiesStdin(g.seg));
			return grouped && isPipe(e.op) && passes ? [...feederWords(entries, m), ...words] : words;
		}
	}
	return words;
}

/** Does a loop or group run what it reads through ssh (`while read l; do ssh h eval "$l"; done`)? */
function runsRemote(body: Entry[]): boolean {
	return body.some((e) => {
		const cmd = stripPrefix(e.seg);
		return cmd.length > 0 && base(cmd[0] as string) === "ssh" && runsVariable(cmd);
	});
}

const remoteSink = (body: Entry[]): { remote: boolean; escalated: boolean } => ({
	remote: true,
	escalated: body.some((e) => e.seg.some((t) => ["sudo", "doas", "su"].includes(base(t)))),
});

/** Words of every statement whose output (or here-string text) a stdin-reading command runs. */
function fedInputs(entries: Entry[]): FedInput[] {
	const out: FedInput[] = [];
	entries.forEach((entry, k) => {
		const cmd = stripPrefix(entry.seg);
		let evalSink = false;
		if (cmd.length > 0 && base(cmd[0] as string) === "eval") {
			const text = cmd.slice(1).join(" ");
			const input = substitutionInput(text);
			if (input !== null) out.push(input);
			const bare = followingSubstitution(entries, k);
			if (bare !== null) {
				const words = bare.flat();
				out.push({ words, remote: false, escalated: false, literal: true });
				evalSink = bare.some(copiesStdin);
			}
			evalSink ||= substitutionCopiesStdin(text);
			if (!evalSink) return;
		}
		const ssh = evalSink || cmd.length === 0 ? null : sshSink(cmd);
		const body = evalSink ? [] : groupBody(entries, k);
		const groupSink = groupRunsStdin(body);
		const shell =
			evalSink || groupSink || (cmd.length === 0 ? loginShell(entry.seg) : readsStdin(cmd));
		if (!shell && ssh === null) return;
		const sink = { remote: ssh !== null, escalated: ssh?.escalated ?? false };
		const sinks = groupSink && runsRemote(body) ? [sink, remoteSink(body)] : [sink];
		if (isPipe(entry.op)) {
			for (const s of sinks) out.push({ words: feederWords(entries, k), ...s });
		}
		const next = entries[groupSink ? k + body.length : k + 1];
		if (next !== undefined && (next.op.endsWith("<<<") || next.op.endsWith("<("))) {
			const words = [...next.seg];
			const from = (groupSink ? k + body.length : k + 1) + 1;
			for (let j = from; j < entries.length && (entries[j] as Entry).op.startsWith("("); j++) {
				words.push(...(entries[j] as Entry).seg);
			}
			for (const s of sinks) out.push({ words, ...s });
		}
	});
	return out;
}

/** Verbs and launchers a fed text can start with (a command substitution splits its words). */
const TEXT_STARTS = new Set([
	...Object.keys(VERB_KINDS),
	...SHELLS,
	...WRAPPERS,
	"su",
	"sg",
	"eval",
	"find",
	"zfs",
]);

/** The fed words read as shell text: each word alone, and the tail from every plausible command start. */
function fedTexts(words: string[]): string[] {
	const tails = words
		.map((w, i) =>
			TEXT_STARTS.has(base(w.split(/\s/)[0] as string)) ? words.slice(i).join(" ") : "",
		)
		.filter((t) => t !== "");
	return [...tails, ...words];
}

/** A fed word the matcher cannot resolve to a literal (expansion or overflow). */
function opaque(words: string[]): boolean {
	return words.some((w) => w.includes("$") || w.startsWith(OVERFLOW));
}

const verbsOf = (words: string[]): string[] =>
	words.flatMap((w) => w.split(/[\s();|&"'<>:=+?-]+/)).map((w) => base(w));

/** The floor kind a fed input hits: literals are matched, opaque text fails closed. */
function inputKind(
	input: FedInput,
	kinds: Set<string>,
	opts: MatchOptions,
	depth: number,
): string | null {
	const { words } = input;
	if (input.remote) {
		if (!kinds.has("ssh-destructive")) return null;
		const remote = fedTexts(words).some((t) => remoteDestructive(t, input.escalated, depth + 1));
		const unknown =
			opaque(words) && verbsOf(words).some((v) => v === "zfs" || (input.escalated && v === "rm"));
		return remote || unknown ? "ssh-destructive" : null;
	}
	for (const text of fedTexts(words)) {
		const nested = firstKind(text, kinds, opts, depth + 1);
		if (nested !== null) return nested;
	}
	if (input.literal === true || !opaque(words)) return null;
	for (const verb of verbsOf(words)) {
		const kind = VERB_KINDS[verb];
		if (kind !== undefined && kinds.has(kind)) return kind;
	}
	return null;
}

/** Shell text piped or here-stringed into a shell. */
function fedKind(
	entries: Entry[],
	kinds: Set<string>,
	opts: MatchOptions,
	depth: number,
): string | null {
	for (const input of fedInputs(entries)) {
		const kind = inputKind(input, kinds, opts, depth);
		if (kind !== null) return kind;
	}
	return null;
}

function matchKinds(seg: Segment, kinds: Set<string>, opts: MatchOptions): string | null {
	const cmd = stripPrefix(seg);
	if (cmd.length === 0) return null;
	const name = base(cmd[0] as string);
	const args = cmd.slice(1);
	if (kinds.has("rm-root") && name === "rm" && matchRmRoot(args)) return "rm-root";
	if (kinds.has("force-push-main") && name === "git" && matchForcePush(args, opts)) {
		return "force-push-main";
	}
	if (kinds.has("ssh-destructive") && name === "ssh" && matchSsh(args)) return "ssh-destructive";
	return null;
}

const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** Commands run by `find -exec` / `-execdir` / `-ok` / `-okdir`, up to the `;` or `+` terminator. */
function findExecCommands(args: string[]): Segment[] {
	const out: Segment[] = [];
	for (let i = 0; i < args.length; i++) {
		if (!FIND_EXEC.has(args[i] as string)) continue;
		let end = i + 1;
		while (end < args.length && args[end] !== ";" && args[end] !== "+") end++;
		out.push(args.slice(i + 1, end));
		i = end;
	}
	return out;
}

function segmentKind(
	seg: Segment,
	kinds: Set<string>,
	opts: MatchOptions,
	depth: number,
): string | null {
	if (depth > MAX_DEPTH) return kinds.values().next().value ?? null;
	const kind = matchKinds(seg, kinds, opts);
	if (kind !== null) return kind;
	const cmd = stripPrefix(seg);
	if (cmd.length === 0) return null;
	const name = base(cmd[0] as string);
	const inner = innerCommand(name, cmd.slice(1));
	if (inner !== null) {
		const nested = firstKind(inner, kinds, opts, depth + 1);
		if (nested !== null) return nested;
		const sub = name === "eval" ? null : substitutionInput(inner);
		const fromSub = sub === null ? null : inputKind(sub, kinds, opts, depth);
		if (fromSub !== null) return fromSub;
	}
	if (name === "find") {
		for (const exec of findExecCommands(cmd.slice(1))) {
			const nested = segmentKind(exec, kinds, opts, depth + 1);
			if (nested !== null) return nested;
		}
	}
	return null;
}

/** Substitutions inspected per command (bounds the raw scan). */
const MAX_SUBSTITUTIONS = 32;
/** Substitutions the any-position scan inspects per text (scan work is bounded separately). */
const MAX_ANYWHERE = 128;
/** Characters the raw substitution scan may read in one match; more is refused (fail closed). */
const MAX_SCAN_WORK = 2_000_000;
let scanWork = 0;

/** Where program text can start: after `eval` or a shell's `-c`. */
const PROGRAM_START = /(?:^|[\s/])(?:eval|(?:ba|z|da|k|a)?sh\s(?:[^"';&|]*\s)?-[A-Za-z]*c)\s/;

/** Index just past the `)` that closes a `$(` whose body starts at `from` (quoted `)` skipped). */
function closeParen(text: string, from: number): number {
	let level = 1;
	let quote = "";
	let end = from;
	while (end < text.length && level > 0) {
		const c = text[end] as string;
		if (c === "\\") end++;
		else if (quote !== "") {
			if (c === quote) quote = "";
		} else if (c === "'" || c === '"') quote = c;
		else if (c === "(") level++;
		else if (c === ")") level--;
		end++;
	}
	scanWork += end - from;
	if (scanWork > MAX_SCAN_WORK) throw new Error("too much substitution text");
	return level === 0 ? end - 1 : end;
}

/**
 * Bodies of `$(...)` and backtick substitutions found in the raw text after `eval` / `sh -c`
 * (`bash -c "$(...)"`), or anywhere when `anywhere`. The tokenizer ends a double quote at the
 * first inner `"`, so nested quotes are read here.
 */
function programSubstitutions(command: string, anywhere = false): string[] {
	const out: string[] = [];
	const ctx = anywhere ? { index: 0 } : PROGRAM_START.exec(command);
	if (ctx === null) return out;
	scanWork += command.length - ctx.index;
	if (scanWork > MAX_SCAN_WORK) throw new Error("too much substitution text");
	const found = (text: string, token: string): number => {
		const at = text.indexOf(token, ctx.index);
		return at;
	};
	let dollar = found(command, "$(");
	let tick = found(command, "`");
	for (let seen = 0; seen < MAX_SUBSTITUTIONS && (dollar >= 0 || tick >= 0); seen++) {
		if (dollar >= 0 && (tick < 0 || dollar < tick)) {
			const end = closeParen(command, dollar + 2);
			out.push(command.slice(dollar + 2, end));
			const next = end + 1;
			dollar = command.indexOf("$(", next);
			if (tick >= 0 && tick < next) tick = command.indexOf("`", next);
		} else {
			const end = command.indexOf("`", tick + 1);
			out.push(command.slice(tick + 1, end < 0 ? command.length : end));
			const next = end < 0 ? command.length : end + 1;
			tick = command.indexOf("`", next);
			if (dollar >= 0 && dollar < next) dollar = command.indexOf("$(", next);
		}
	}
	if (dollar >= 0 || tick >= 0) throw new Error("too many substitutions");
	return out;
}

/** A `$(...)` or backtick substitution outside single quotes: its body, and where it starts. */
interface Substitution {
	body: string;
	at: number;
}

/**
 * Every substitution in shell text that is not single-quoted: it runs even inside double
 * quotes (`echo "$(rm -rf /)"`) or an assignment. Nested ones are found when a body is matched.
 */
function substitutionsOf(text: string): Substitution[] {
	const out: Substitution[] = [];
	scanWork += text.length;
	if (scanWork > MAX_SCAN_WORK) throw new Error("too much substitution text");
	let double = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i] as string;
		if (c === "\\") i++;
		else if (c === "'" && !double) {
			const end = text.indexOf("'", i + 1);
			if (end < 0) break;
			i = end;
		} else if (c === '"') double = !double;
		else if (c === "$" && text[i + 1] === "{") {
			// A parameter default (`${X:-text}`) is text the shell may run: scan it as a body.
			let end = i + 2;
			for (let depth = 1; end < text.length; end++) {
				if (text[end] === "{" && text[end - 1] === "$") depth++;
				else if (text[end] === "}" && --depth === 0) break;
			}
			scanWork += end - i;
			if (scanWork > MAX_SCAN_WORK) throw new Error("too much substitution text");
			const word = /^\w+:?[-=+]([\s\S]*)$/.exec(text.slice(i + 2, end));
			if (word !== null) out.push({ body: defaultText(word[1] as string), at: i });
		} else if (c === "$" && text[i + 1] === "(") {
			if (out.length >= MAX_ANYWHERE) throw new Error("too many substitutions");
			const end = closeParen(text, i + 2);
			if (end >= text.length) throw new Error("unterminated substitution");
			out.push({ body: text.slice(i + 2, end), at: i });
			i = end;
		} else if (c === "`") {
			if (out.length >= MAX_ANYWHERE) throw new Error("too many substitutions");
			let end = i + 1;
			while (end < text.length && text[end] !== "`") end += text[end] === "\\" ? 2 : 1;
			out.push({ body: text.slice(i + 1, end).replace(/\\`/g, "`"), at: i });
			i = end;
		}
	}
	return out;
}

/** A parameter default with each substitution span replaced by a word (those are scanned on their own). */
function defaultText(text: string): string {
	return text.replace(/\$\([^)]*\)|`[^`]*`/g, " x ");
}

/** A heredoc operator (not `<<<`): optional `-`, then a delimiter word that is quoted, backslashed or bare. */
const HEREDOC_OP = /^<<(-?)[ \t]*(?:(['"])([A-Za-z_]\w*)\2|(\\?)([A-Za-z_]\w*))(?=[\s;&|<>()]|$)/;

/** A heredoc whose body starts after the current line. */
interface PendingHeredoc {
	word: string;
	literal: boolean;
	tabs: boolean;
	inSubstitution: boolean;
}

/**
 * Where a heredoc body that starts at `from` ends, as bash 5 ends it: the exact word on a line of
 * its own, after tabs for `<<-`; `word)` also ends it inside `$(...)`. Null when it never ends.
 */
function heredocEnd(
	text: string,
	from: number,
	doc: PendingHeredoc,
): { line: number; after: number } | null {
	for (let line = from; line < text.length; ) {
		let start = line;
		if (doc.tabs) while (text[start] === "\t") start++;
		const after = start + doc.word.length;
		const next = text[after];
		const ends = next === undefined || next === "\n" || (next === ")" && doc.inSubstitution);
		if (ends && text.startsWith(doc.word, start)) return { line, after };
		const newline = text.indexOf("\n", line);
		if (newline < 0) return null;
		line = newline + 1;
	}
	return null;
}

/** Whether `#` at `at` starts a comment: it begins a word in shell code. */
function startsComment(text: string, at: number): boolean {
	return at === 0 || /[\s;&|()]/.test(text[at - 1] as string);
}

/**
 * Text with the bodies of quoted heredocs (`<<'EOF'`) removed: they are literal, never code.
 * Only a real heredoc operator counts, one in shell code: a `<<'E'` inside quotes is text, and
 * what follows it still runs. On anything it cannot follow it stops and keeps the rest, so
 * text it is unsure about is scanned (more blocking, never less).
 */
function stripQuotedHeredocs(text: string): string {
	let out = "";
	const stack: string[] = [];
	const pending: PendingHeredoc[] = [];
	let i = 0;
	while (i < text.length) {
		const c = text[i] as string;
		const top = stack[stack.length - 1];
		if (top === '"') {
			if (c === "\\") {
				out += text.slice(i, i + 2);
				i += 2;
				continue;
			}
			if (c === '"') stack.pop();
			else if (c === "`") stack.push(c);
			else if (c === "$" && text[i + 1] === "(") {
				stack.push(")");
				out += "$(";
				i += 2;
				continue;
			}
			out += c;
			i++;
			continue;
		}
		if (c === "\\") {
			out += text.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (c === "'" || (c === "$" && text[i + 1] === "'")) {
			const open = c === "'" ? i : i + 1;
			let end = open + 1;
			while (end < text.length && text[end] !== "'") end += c === "$" && text[end] === "\\" ? 2 : 1;
			if (end >= text.length) return out + text.slice(i);
			out += text.slice(i, end + 1);
			i = end + 1;
			continue;
		}
		if (c === "#" && startsComment(text, i)) {
			const newline = text.indexOf("\n", i);
			const end = newline < 0 ? text.length : newline;
			out += text.slice(i, end);
			i = end;
			continue;
		}
		if (c === "<" && text.startsWith("<<<", i)) {
			out += "<<<";
			i += 3;
			continue;
		}
		if (c === "<" && text[i + 1] === "<") {
			const op = HEREDOC_OP.exec(text.slice(i));
			if (op === null || stack.includes("`")) return out + text.slice(i);
			pending.push({
				word: (op[3] ?? op[5]) as string,
				literal: op[2] !== undefined || op[4] === "\\",
				tabs: op[1] === "-",
				inSubstitution: stack.includes(")"),
			});
			out += op[0];
			i += op[0].length;
			continue;
		}
		if (c === "\n" && pending.length > 0) {
			out += c;
			i++;
			for (let doc = pending.shift(); doc !== undefined; doc = pending.shift()) {
				const end = heredocEnd(text, i, doc);
				if (end === null) return out + text.slice(i);
				out += text.slice(doc.literal ? end.line : i, end.after);
				i = end.after;
				if (pending.length > 0) {
					if (text[i] !== "\n") return out + text.slice(i);
					out += "\n";
					i++;
				}
			}
			continue;
		}
		if (c === '"') stack.push(c);
		else if (c === "`") {
			if (top === "`") stack.pop();
			else stack.push(c);
		} else if (c === "$" && text[i + 1] === "(") {
			stack.push(")");
			out += "$(";
			i += 2;
			continue;
		} else if (c === "(") stack.push(c);
		else if (c === ")" && (top === ")" || top === "(")) stack.pop();
		out += c;
		i++;
	}
	return out;
}

/** An `ssh` word before a substitution: its output may be the remote command. */
const SSH_BEFORE = /(?:^|[\s;&|(/])ssh\s/;

/** The floor kind a substitution anywhere in the command hits (as a command, or as an ssh remote command). */
function substitutionKind(
	command: string,
	kinds: Set<string>,
	opts: MatchOptions,
	depth: number,
): string | null {
	if (!/\$[({]|`/.test(command)) return null;
	const prepared = prepare(stripQuotedHeredocs(command));
	for (const { body, at } of substitutionsOf(prepared)) {
		const nested = firstKind(body, kinds, opts, depth + 1);
		if (nested !== null) return nested;
		if (!kinds.has("ssh-destructive") || !SSH_BEFORE.test(prepared.slice(0, at))) continue;
		const input = substitutionInput(`$(${body})`);
		const remote =
			input === null ? null : inputKind({ ...input, remote: true }, kinds, opts, depth);
		if (remote !== null) return remote;
	}
	return null;
}

function firstKind(
	command: string,
	kinds: Set<string>,
	opts: MatchOptions,
	depth: number,
): string | null {
	if (depth > MAX_DEPTH) return kinds.values().next().value ?? null;
	const bodies = programSubstitutions(command);
	for (let n = 0; n < bodies.length; n++) {
		if (n >= MAX_SUBSTITUTIONS) throw new Error("too many substitutions");
		const body = bodies[n] as string;
		bodies.push(...programSubstitutions(body, true));
		const sub = substitutionInput(`$(${body})`);
		const found = sub === null ? null : inputKind(sub, kinds, opts, depth);
		if (found !== null) return found;
	}
	const entries = toEntries(command);
	for (const { seg } of entries) {
		const kind = segmentKind(seg, kinds, opts, depth);
		if (kind !== null) return kind;
	}
	return fedKind(entries, kinds, opts, depth) ?? substitutionKind(command, kinds, opts, depth);
}

/** Commands longer than this (UTF-16 units) are not parsed: blocked (fail closed). */
export const MAX_COMMAND_LENGTH = 262_144;
/** Commands with more words than this are not parsed: blocked (fail closed). */
export const MAX_WORDS = 50_000;

/** Why the matcher refuses to parse a command, or null when it is within bounds. */
function overLimit(command: string): string | null {
	if (command.length > MAX_COMMAND_LENGTH) return `more than ${MAX_COMMAND_LENGTH} characters`;
	const words = command.match(/[^\s;&|()]+/g)?.length ?? 0;
	return words > MAX_WORDS ? `more than ${MAX_WORDS} words` : null;
}

/**
 * Return the first floor rule a command violates, or `null`. Matching is driven by each
 * rule's `kind`; the hit carries the rule's own `id`. Fail closed: a command over the input
 * limits, or one the parser cannot handle, is a hit on the first rule.
 */
export function matchDenyFloor(
	command: string,
	floor: FloorRule[],
	opts: MatchOptions = {},
): FloorHit | null {
	if (floor.length === 0 || command.trim() === "") return null;
	const byKind = new Map<string, FloorRule>();
	for (const rule of floor) if (!byKind.has(rule.kind)) byKind.set(rule.kind, rule);
	const refuse = (why: string): FloorHit => ({
		ruleId: (floor[0] as FloorRule).id,
		message: `Blocked by the deny floor (${(floor[0] as FloorRule).id}): the command ${why}, so it cannot be checked. Split it into smaller commands.`,
	});
	const limit = overLimit(command);
	if (limit !== null) return refuse(`has ${limit}`);
	let kind: string | null;
	scanWork = 0;
	try {
		kind = firstKind(command, new Set(byKind.keys()), opts, 0);
	} catch {
		return refuse("could not be parsed");
	}
	if (kind === null) return null;
	const rule = byKind.get(kind) as FloorRule;
	return {
		ruleId: rule.id,
		message: `Blocked by the deny floor (${rule.id}): this command is never allowed in any harness. Find another way to do this, or report it at the end of the task.`,
	};
}

/** Extract the shell command from an allow entry such as `Bash(rm -rf x:*)`. */
function allowCommand(entry: string): string {
	const m = /^Bash\((.*)\)$/s.exec(entry);
	const inner = m?.[1] ?? entry;
	return inner.replace(/(:\*|\s\*)$/, "");
}

const WILDCARD_PROBES = [" /", " ~", " origin main"];

/** An entry overlaps the floor if it names a floor command or is a prefix wildcard covering one. */
export function overlapsFloor(entry: string, floor: FloorRule[]): boolean {
	const cmd = allowCommand(entry);
	if (matchDenyFloor(cmd, floor) !== null) return true;
	const wildcard = /(:\*|\s\*)$/.test(entry.replace(/^Bash\((.*)\)$/s, "$1"));
	const openEnded = (cmd.split(/\s+/).pop() ?? "").startsWith("-");
	return (
		wildcard &&
		openEnded &&
		WILDCARD_PROBES.some((probe) => matchDenyFloor(cmd + probe, floor) !== null)
	);
}

/** Union allow list: trimmed, deduplicated, minus entries that would allow a floor command. */
export function resolveAllow(p: Permissions): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of p.allow) {
		const entry = raw.trim();
		if (entry === "" || seen.has(entry)) continue;
		seen.add(entry);
		if (!overlapsFloor(entry, p.denyFloor)) out.push(entry);
	}
	return out;
}
