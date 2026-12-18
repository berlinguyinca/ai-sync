import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getClaudeDir, getPiConfigDir } from "../../platform/paths.js";
import { ALL_ENVIRONMENTS } from "../environment.js";
import type { DiffItem } from "./diff.js";
import type { HarnessId, Policy } from "./schema.js";
import { planSkillExposure, type SkillPlanEntry } from "./skills.js";

/** Differing local copies are conflicts, never touched; symlinks are never followed. */
export interface SkillApplyResult {
	changed: string[];
	conflicts: string[];
	skipped: string[];
}

const MAX_ENTRIES = 5000;
const MAX_PROOF_BYTES = 64 * 1024;

type TreeHash = { kind: "ok"; hash: string } | { kind: "unsafe"; why: string };

/** Content hash of a directory tree (length-framed names, modes, bytes). Symlinks are unsafe. */
async function hashTree(root: string): Promise<TreeHash> {
	const h = createHash("sha256");
	let count = 0;
	const walk = async (dir: string, rel: string): Promise<string | null> => {
		for (const name of (await fs.readdir(dir)).sort()) {
			if (++count > MAX_ENTRIES) return "too many entries";
			const full = path.join(dir, name);
			const rp = rel === "" ? name : `${rel}/${name}`;
			const st = await fs.lstat(full);
			if (st.isSymbolicLink()) return `contains a symlink (${rp})`;
			if (st.isDirectory()) {
				h.update(`d:${JSON.stringify(rp)}\n`);
				const bad = await walk(full, rp);
				if (bad) return bad;
			} else if (st.isFile()) {
				const data = await fs.readFile(full);
				h.update(`f:${JSON.stringify(rp)}:${st.mode & 0o777}:${data.length}:`);
				h.update(data);
			} else return `special file (${rp})`;
		}
		return null;
	};
	const bad = await walk(root, "").catch((e: Error) => `unreadable (${e.message})`);
	return bad ? { kind: "unsafe", why: bad } : { kind: "ok", hash: h.digest("hex") };
}

const lstatOrNull = (p: string) => fs.lstat(p).catch(() => null);

async function isRealDir(p: string): Promise<boolean> {
	return (await lstatOrNull(p))?.isDirectory() ?? false;
}

async function copyTree(src: string, dest: string): Promise<void> {
	await fs.mkdir(dest);
	for (const name of await fs.readdir(src)) {
		const s = path.join(src, name);
		const st = await fs.lstat(s);
		if (st.isDirectory()) await copyTree(s, path.join(dest, name));
		else if (st.isFile()) await fs.copyFile(s, path.join(dest, name));
		else throw new Error(`refusing to copy non-regular entry ${s}`);
	}
}

type SkillState = "in-sync" | "missing" | "differs" | "source-missing" | "no-harness";

interface Inspection {
	state: SkillState;
	why?: string;
	identicalDuplicate?: boolean;
}

async function inspect(e: SkillPlanEntry): Promise<Inspection> {
	return inspectRaw(e).catch(() => ({ state: "differs", why: "unreadable" }));
}

async function inspectRaw(e: SkillPlanEntry): Promise<Inspection> {
	if (e.mechanism !== "native-shared" && !(await isRealDir(path.dirname(path.dirname(e.target))))) {
		return { state: "no-harness" };
	}
	if (!(await isRealDir(e.source))) return { state: "source-missing" };
	if (e.mechanism === "native-shared") return { state: "in-sync" };
	if ((await lstatOrNull(path.dirname(e.target)))?.isSymbolicLink())
		return { state: "differs", why: "skills dir is a symlink" };
	const t = await lstatOrNull(e.target);
	if (t === null) return { state: "missing" };
	if (t.isSymbolicLink()) {
		const real = await fs.realpath(e.target).catch(() => null);
		if (e.mechanism === "symlink" && real === (await fs.realpath(e.source))) {
			return { state: "in-sync" };
		}
		return { state: "differs", why: "target is a link to something else" };
	}
	if (!t.isDirectory()) return { state: "differs", why: "target is not a directory" };
	const [a, b] = await Promise.all([hashTree(e.target), hashTree(e.source)]);
	if (a.kind === "unsafe" || b.kind === "unsafe") return { state: "differs", why: "unsafe tree" };
	if (a.hash !== b.hash) return { state: "differs", why: "content differs from planned copy" };
	return e.mechanism === "copy"
		? { state: "in-sync" }
		: { state: "differs", identicalDuplicate: true, why: "identical duplicate" };
}

async function replaceDuplicateWithLink(e: SkillPlanEntry): Promise<boolean> {
	const aside = `${e.target}.ai-sync-old-${process.pid}`;
	await fs.rename(e.target, aside);
	const [a, b] = await Promise.all([hashTree(aside), hashTree(e.source)]);
	if (a.kind !== "ok" || b.kind !== "ok" || a.hash !== b.hash) {
		await fs.rename(aside, e.target);
		return false;
	}
	await fs.symlink(e.source, e.target, "dir");
	await fs.rm(aside, { recursive: true });
	return true;
}

const label = (e: SkillPlanEntry): string => `${e.harness}:${e.skill}`;

/** Applies the plan. Differing local copies land in `conflicts` and stay byte-identical. */
export async function applySkillExposure(
	plan: readonly SkillPlanEntry[],
): Promise<SkillApplyResult> {
	const out: SkillApplyResult = { changed: [], conflicts: [], skipped: [] };
	for (const e of plan) {
		try {
			await applyOne(e, out);
		} catch {
			await fs.rm(`${e.target}.ai-sync-new-${process.pid}`, { recursive: true, force: true });
			out.conflicts.push(label(e));
		}
	}
	return out;
}

async function applyOne(e: SkillPlanEntry, out: SkillApplyResult): Promise<void> {
	{
		const ins = await inspect(e);
		if (ins.state === "no-harness" || ins.state === "source-missing") out.skipped.push(label(e));
		else if (ins.state === "missing") {
			if (e.mechanism === "symlink") {
				await fs.mkdir(path.dirname(e.target), { recursive: true });
				await fs.symlink(e.source, e.target, "dir");
			} else if ((await hashTree(e.source)).kind !== "ok") {
				out.conflicts.push(label(e));
				return;
			} else {
				await fs.mkdir(path.dirname(e.target), { recursive: true });
				const stage = `${e.target}.ai-sync-new-${process.pid}`;
				await copyTree(e.source, stage);
				await fs.rename(stage, e.target);
			}
			out.changed.push(label(e));
		} else if (ins.identicalDuplicate) {
			if (await replaceDuplicateWithLink(e)) out.changed.push(label(e));
			else out.conflicts.push(label(e));
		} else if (ins.state === "differs") out.conflicts.push(label(e));
	}
}

/** Where a harness expects `<skill>/SKILL.md`. */
function expectedSkillDir(h: HarnessId, skill: string, home: string): string {
	if (h === "claude") return path.join(getClaudeDir(), "skills", skill);
	if (h === "pi") return path.join(getPiConfigDir(), "skills", skill);
	return path.join(home, ".agents", "skills", skill);
}

async function within(file: string, roots: string[]): Promise<boolean> {
	const real = await fs.realpath(file);
	const resolved = await Promise.all(roots.map((r) => fs.realpath(r).catch(() => "\0")));
	return resolved.some((r) => real.startsWith(r + path.sep));
}

/** Static proof (no execution): SKILL.md resolves inside the skills roots, name matches. */
export async function proveSkillLoaded(
	h: HarnessId,
	skill: string,
	home: string,
): Promise<"proven" | "unproven"> {
	const dir = expectedSkillDir(h, skill, home);
	const file = path.join(dir, "SKILL.md");
	try {
		if (!(await within(file, [path.dirname(dir), path.join(home, ".agents", "skills")]))) {
			return "unproven";
		}
		const handle = await fs.open(file, "r");
		try {
			if (!(await handle.stat()).isFile()) return "unproven";
			const buf = Buffer.alloc(MAX_PROOF_BYTES);
			const { bytesRead } = await handle.read(buf, 0, MAX_PROOF_BYTES, 0);
			const head = buf.subarray(0, bytesRead).toString("utf8").replaceAll("\r\n", "\n");
			const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(head)?.[1];
			const name = front?.match(/^name:\s*["']?([^"'\n]+?)["']?\s*$/m)?.[1];
			return name === skill ? "proven" : "unproven";
		} finally {
			await handle.close();
		}
	} catch {
		return "unproven";
	}
}

const STATE_ITEM: Record<Exclude<SkillState, "in-sync">, [DiffItem["status"], string]> = {
	"no-harness": ["skipped", "harness config dir not found"],
	"source-missing": ["missing", "shared copy not found"],
	missing: ["missing", "not exposed"],
	differs: ["differs", "differs"],
};

/** `skill:<name>` diff items, one per planned (harness, skill). Read-only. */
export async function diffSkillExposure(
	plan: readonly SkillPlanEntry[],
	home: string,
): Promise<DiffItem[]> {
	const items: DiffItem[] = [];
	for (const e of plan) {
		const base = { harness: e.harness, path: `skill:${e.skill}` };
		const ins = await inspect(e);
		if (ins.state !== "in-sync") {
			const [status, reason] = STATE_ITEM[ins.state];
			items.push({ ...base, status, reason: ins.why ?? reason });
		} else if ((await proveSkillLoaded(e.harness, e.skill, home)) === "proven") {
			items.push({ ...base, status: "in-sync", reason: "proven" });
		} else items.push({ ...base, status: "differs", reason: "SKILL.md not provable" });
	}
	return items;
}

export function skillPlanFor(
	policy: Policy,
	home: string,
	harnesses: readonly HarnessId[],
): SkillPlanEntry[] {
	return planSkillExposure(policy, home, ALL_ENVIRONMENTS).filter((e) =>
		harnesses.includes(e.harness),
	);
}
