import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import type { HarnessId } from "./schema.js";

/**
 * Import of the union allow list from Claude, Codex and OpenCode configs
 * (spec §The policy source — Permissions). Read-only: nothing is written into harness configs.
 *
 * Entries are normalized to Claude's `Bash(<prefix>:*)` form so `resolveAllow` can consume them.
 * Stale one-off entries (a PID, a single-file script run, a commit SHA) are reported, not
 * imported. An entry denied in any harness is never allowed: deny wins and it is reported.
 * Codex `trust_level` project lists are not imported; they collapse to the single posture.
 */

export interface PermissionImport {
	allow: string[];
	report: {
		dropped: { entry: string; reason: string }[];
		denies: { harness: HarnessId; entry: string }[];
		unmapped: string[];
	};
}

type Json = Record<string, unknown>;
type Report = PermissionImport["report"];
interface Found {
	harness: HarnessId;
	entry: string;
}

const isObject = (v: unknown): v is Json =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] =>
	Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

async function readText(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf8");
	} catch {
		return null;
	}
}

async function readJson(file: string, label: string, report: Report): Promise<Json | null> {
	const text = await readText(file);
	if (text === null) return null;
	try {
		const parsed: unknown = JSON.parse(text);
		if (isObject(parsed)) return parsed;
	} catch {
		// fall through to the report
	}
	report.unmapped.push(`${label}: not a readable JSON object, skipped`);
	return null;
}

const SCRIPT_EXT = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl)$/;
const INTERPRETERS = new Set(["bash", "sh", "zsh", "python", "python3", "node", "ruby", "perl"]);
const PID_COMMANDS = new Set(["kill", "wait", "pkill", "killall"]);

/** Why an entry is a one-off rather than a durable rule, or null when it is durable. */
export function staleReason(entry: string): string | null {
	const m = /^Bash\((.*)\)$/s.exec(entry);
	if (m === null) return null;
	const cmd = (m[1] as string).replace(/(:\*|\s\*)$/, "");
	const toks = cmd.split(/\s+/).filter(Boolean);
	const name = path.posix.basename(toks[0] ?? "");
	if (PID_COMMANDS.has(name) && toks.slice(1).some((t) => /^\d{2,}$/.test(t))) {
		return "contains a process id literal";
	}
	const target = INTERPRETERS.has(name) ? toks.slice(1).find((t) => !t.startsWith("-")) : toks[0];
	if (target !== undefined && SCRIPT_EXT.test(target)) return "runs a single script file";
	if (toks.some((t) => /^[0-9a-f]{40}$/.test(t))) return "contains a commit SHA literal";
	return null;
}

/** Read one JS-style string literal starting at the opening quote; returns [value, nextIndex]. */
function readString(s: string, start: number): [string, number] | null {
	const quote = s[start];
	let out = "";
	for (let i = start + 1; i < s.length; i++) {
		const c = s[i] as string;
		if (c === "\\" && i + 1 < s.length) out += s[++i];
		else if (c === quote) return [out, i + 1];
		else out += c;
	}
	return null;
}

/** Parse `["a", "b"]` into tokens; null for nested alternatives or malformed lists. */
function readTokens(s: string): string[] | null {
	const toks: string[] = [];
	let i = 0;
	while (i < s.length) {
		const c = s[i] as string;
		if (c === "," || /\s/.test(c)) i++;
		else if (c === '"' || c === "'") {
			const r = readString(s, i);
			if (r === null) return null;
			toks.push(r[0]);
			i = r[1];
		} else return null;
	}
	return toks;
}

const RULE_RE =
	/^\s*prefix_rule\(\s*pattern\s*=\s*\[(.*)\]\s*,\s*decision\s*=\s*"([a-z]+)"\s*\)\s*$/;

const shellEntry = (cmd: string): string => `Bash(${cmd})`;
const prefixEntry = (cmd: string): string => `Bash(${cmd}:*)`;

function parseCodexRules(text: string, found: Found[], denies: Found[], report: Report): void {
	for (const line of text.split(/\r?\n/)) {
		if (line.trim() === "" || line.trim().startsWith("#")) continue;
		const m = RULE_RE.exec(line);
		const toks = m === null ? null : readTokens(m[1] as string);
		if (m === null || toks === null || toks.length === 0) {
			report.unmapped.push(`codex rules: unparseable rule skipped: ${line.trim().slice(0, 80)}`);
			continue;
		}
		const decision = m[2];
		if (decision !== "allow" && decision !== "forbidden") continue;
		const isShell = INTERPRETERS.has(path.posix.basename(toks[0] as string)) && toks.length > 1;
		const entry = isShell ? shellEntry(toks.join(" ")) : prefixEntry(toks.join(" "));
		(decision === "allow" ? found : denies).push({ harness: "codex", entry });
	}
}

/** OpenCode bash pattern to a neutral entry; a bare `*` is the posture, not an entry. */
function openCodeEntry(pattern: string): string | null {
	if (pattern === "*") return null;
	const m = /^(.*?)\s*\*$/.exec(pattern);
	return m === null ? shellEntry(pattern) : prefixEntry(m[1] as string);
}

function parseOpenCode(bash: unknown, found: Found[], denies: Found[], report: Report): void {
	if (typeof bash === "string") {
		if (bash === "allow") report.unmapped.push("opencode permission.bash: blanket allow (posture)");
		return;
	}
	if (!isObject(bash)) return;
	for (const [pattern, action] of Object.entries(bash)) {
		const entry = openCodeEntry(pattern);
		if (action === "allow" && entry === null) {
			report.unmapped.push("opencode permission.bash: blanket `*` allow (posture)");
		} else if (entry === null) continue;
		else if (action === "allow") found.push({ harness: "opencode", entry });
		else if (action === "deny") denies.push({ harness: "opencode", entry });
	}
}

async function readCodex(home: string, found: Found[], denies: Found[], report: Report) {
	const dir = process.env.CODEX_HOME || path.join(home, ".codex");
	let files: string[] = [];
	try {
		files = (await fs.readdir(path.join(dir, "rules")))
			.filter((f) => f.endsWith(".rules") && f !== "ai-sync.rules")
			.sort();
	} catch {
		// no rules directory
	}
	for (const f of files) {
		const text = await readText(path.join(dir, "rules", f));
		if (text !== null) parseCodexRules(text, found, denies, report);
	}
	const toml = await readText(path.join(dir, "config.toml"));
	if (toml === null) return;
	try {
		const projects = parseToml(toml).projects;
		const trusted = isObject(projects)
			? Object.values(projects).filter((p) => isObject(p) && p.trust_level === "trusted").length
			: 0;
		if (trusted > 0) {
			report.unmapped.push(
				`codex config.toml: ${trusted} trust_level project paths not imported (collapsed to the posture)`,
			);
		}
	} catch {
		report.unmapped.push("codex config.toml: not valid TOML, skipped");
	}
}

/** Build the union allow list from the current harness configs under `home`. */
export async function importPermissions(home: string): Promise<PermissionImport> {
	const report: Report = { dropped: [], denies: [], unmapped: [] };
	const found: Found[] = [];
	const denies: Found[] = [];

	const claude = await readJson(
		path.join(home, ".claude", "settings.json"),
		".claude/settings.json",
		report,
	);
	const perms = claude?.permissions;
	if (isObject(perms)) {
		for (const entry of strings(perms.allow)) found.push({ harness: "claude", entry });
		for (const entry of strings(perms.deny)) denies.push({ harness: "claude", entry });
	}

	await readCodex(home, found, denies, report);

	const ocBase = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
	const oc = await readJson(
		path.join(ocBase, "opencode", "opencode.json"),
		"opencode.json",
		report,
	);
	if (isObject(oc?.permission)) parseOpenCode(oc.permission.bash, found, denies, report);

	report.denies = denies.map(({ harness, entry }) => ({ harness, entry: entry.trim() }));
	const deniedBy = new Map(report.denies.map((d) => [d.entry, d.harness]));

	const seen = new Set<string>();
	const allow: string[] = [];
	for (const { entry: raw } of found) {
		const entry = raw.trim();
		if (entry === "" || seen.has(entry)) continue;
		seen.add(entry);
		const denier = deniedBy.get(entry);
		const stale = staleReason(entry);
		if (denier !== undefined) report.dropped.push({ entry, reason: `denied in ${denier}` });
		else if (stale !== null) report.dropped.push({ entry, reason: stale });
		else allow.push(entry);
	}
	return { allow, report };
}
