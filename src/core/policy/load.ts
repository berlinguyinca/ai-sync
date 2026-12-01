import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { type ZodType, z } from "zod";
import {
	HookDef,
	MachineFile,
	McpServer,
	Permissions,
	type Policy,
	type Rule,
	RuleFrontmatter,
	SkillSource,
	Tombstone,
} from "./schema.js";

/** One problem found while loading the policy; `file` is relative to the sync repo. */
export interface PolicyLoadIssue {
	file: string;
	path: string;
	message: string;
}

export class PolicyLoadError extends Error {
	readonly issues: PolicyLoadIssue[];

	constructor(issues: PolicyLoadIssue[]) {
		const lines = issues.map((i) => `  ${i.file}${i.path ? ` [${i.path}]` : ""}: ${i.message}`);
		super(`Invalid policy (${issues.length} issue(s)):\n${lines.join("\n")}`);
		this.name = "PolicyLoadError";
		this.issues = issues;
	}
}

export type LoadResult =
	| { kind: "absent" }
	| { kind: "loaded"; policy: Policy; machine: MachineFile | null };

/** File-level wrappers: each list file holds its item array under one named key. */
const McpFile = z.strictObject({ servers: z.array(McpServer).default([]) });
const SkillsFile = z.strictObject({ sources: z.array(SkillSource).default([]) });
const HooksFile = z.strictObject({ hooks: z.array(HookDef).default([]) });
const TombstonesFile = z.strictObject({ tombstones: z.array(Tombstone).default([]) });

const HOSTNAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isEnoent(err: unknown): boolean {
	return (err as NodeJS.ErrnoException).code === "ENOENT";
}

async function readOptional(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf-8");
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
}

async function dirExists(dir: string): Promise<boolean> {
	try {
		return (await fs.stat(dir)).isDirectory();
	} catch (err) {
		if (isEnoent(err)) return false;
		throw err;
	}
}

class Collector {
	readonly issues: PolicyLoadIssue[] = [];

	add(file: string, p: string, message: string): void {
		this.issues.push({ file, path: p, message });
	}

	/** Validates `value` against `schema`; records every zod issue and returns undefined on failure. */
	validate<T>(file: string, schema: ZodType<T>, value: unknown): T | undefined {
		const r = schema.safeParse(value);
		if (r.success) return r.data;
		for (const i of r.error.issues) this.add(file, i.path.join("."), i.message);
		return undefined;
	}

	yaml(file: string, text: string): { ok: true; value: unknown } | { ok: false } {
		try {
			return { ok: true, value: parseYaml(text) as unknown };
		} catch (err) {
			this.add(file, "", `invalid YAML: ${(err as Error).message.split("\n")[0]}`);
			return { ok: false };
		}
	}
}

function splitFrontmatter(text: string): { meta: string; body: string } | null {
	const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text);
	if (!m) return null;
	return { meta: m[1] ?? "", body: m[2] ?? "" };
}

async function loadFile<T>(
	c: Collector,
	repoDir: string,
	rel: string,
	schema: ZodType<T>,
	empty: unknown = {},
): Promise<T | undefined> {
	const text = await readOptional(path.join(repoDir, rel));
	if (text === null) return c.validate(rel, schema, empty);
	const parsed = c.yaml(rel, text);
	if (!parsed.ok) return undefined;
	return c.validate(rel, schema, parsed.value ?? empty);
}

async function loadRules(c: Collector, repoDir: string): Promise<Rule[]> {
	const relDir = path.join("policy", "rules");
	let names: string[];
	try {
		names = await fs.readdir(path.join(repoDir, relDir));
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	const rules: Rule[] = [];
	for (const name of names.filter((n) => n.endsWith(".md")).sort()) {
		const rel = path.join(relDir, name);
		const text = await fs.readFile(path.join(repoDir, rel), "utf-8");
		const split = splitFrontmatter(text);
		if (!split) {
			c.add(rel, "", "missing YAML frontmatter (expected leading --- block)");
			continue;
		}
		const meta = c.yaml(rel, split.meta);
		if (!meta.ok) continue;
		const frontmatter = c.validate(rel, RuleFrontmatter, meta.value);
		if (frontmatter) rules.push({ frontmatter, body: split.body });
	}
	return rules;
}

function checkDuplicateIds(c: Collector, rules: Rule[]): void {
	const seen = new Set<string>();
	for (const r of rules) {
		const id = r.frontmatter.id;
		if (seen.has(id)) c.add("policy/rules", "id", `duplicate rule id "${id}"`);
		seen.add(id);
	}
}

async function loadMachines(
	c: Collector,
	repoDir: string,
	hostname: string,
): Promise<{ all: MachineFile[]; current: MachineFile | null }> {
	const relDir = path.join("policy", "machines");
	let names: string[];
	try {
		names = await fs.readdir(path.join(repoDir, relDir));
	} catch (err) {
		if (isEnoent(err)) return { all: [], current: null };
		throw err;
	}
	// Only the current host's file is loaded; others belong to other machines.
	const own = `${hostname}.yaml`;
	if (!names.includes(own)) return { all: [], current: null };
	const rel = path.join(relDir, own);
	const machine = await loadFile(c, repoDir, rel, MachineFile);
	if (machine && machine.hostname !== hostname) {
		c.add(rel, "hostname", `hostname "${machine.hostname}" does not match file name "${hostname}"`);
		return { all: [], current: null };
	}
	return machine ? { all: [machine], current: machine } : { all: [], current: null };
}

/**
 * Loads and validates `<syncRepoDir>/policy/`. Missing `policy/` yields `absent`.
 * Every problem across all files is collected and thrown once as a PolicyLoadError;
 * a partial policy is never returned.
 */
export async function loadPolicy(
	syncRepoDir: string,
	hostname: string = os.hostname(),
): Promise<LoadResult> {
	if (!(await dirExists(path.join(syncRepoDir, "policy")))) return { kind: "absent" };

	const c = new Collector();
	if (!HOSTNAME.test(hostname)) {
		c.add("policy/machines", "hostname", `invalid hostname "${hostname}"`);
		throw new PolicyLoadError(c.issues);
	}

	const rules = await loadRules(c, syncRepoDir);
	checkDuplicateIds(c, rules);
	const permissions = await loadFile(c, syncRepoDir, "policy/permissions.yaml", Permissions, {
		posture: "no-prompts",
	});
	const mcp = await loadFile(c, syncRepoDir, "policy/mcp.yaml", McpFile);
	const skills = await loadFile(c, syncRepoDir, "policy/skills.yaml", SkillsFile);
	const hooks = await loadFile(c, syncRepoDir, "policy/hooks.yaml", HooksFile);
	const tombstones = await loadFile(c, syncRepoDir, "policy/tombstones.yaml", TombstonesFile);
	const machines = await loadMachines(c, syncRepoDir, hostname);

	if (c.issues.length > 0 || !mcp || !skills || !hooks || !tombstones || !permissions) {
		throw new PolicyLoadError(c.issues);
	}
	return {
		kind: "loaded",
		policy: {
			rules,
			permissions,
			mcp: mcp.servers,
			skills: skills.sources,
			hooks: hooks.hooks,
			machines: machines.all,
			tombstones: tombstones.tombstones,
		},
		machine: machines.current,
	};
}
