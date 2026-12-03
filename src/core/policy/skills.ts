import * as path from "node:path";
import type { Environment } from "../environment.js";
import { HarnessId, ITEM_ID_RE, type Policy } from "./schema.js";

/**
 * Skill exposure planner (pure data, no filesystem access).
 *
 * One physical copy of each skill lives at `<home>/.agents/skills/<name>`. Each harness
 * then sees it through one of three mechanisms:
 *
 * - `native-shared`: the harness reads `~/.agents/skills` itself; nothing to create and
 *   `target === source`.
 * - `symlink`: `target` is a link to `source` inside the harness's own skills dir.
 * - `copy`: `target` is a real copy of `source` (must be refreshed when source changes).
 */
export type Exposure = "native-shared" | "symlink" | "copy";

export interface SkillPlanEntry {
	harness: HarnessId;
	skill: string;
	mechanism: Exposure;
	/** Where the harness finds the skill. */
	target: string;
	/** Physical copy: `<home>/.agents/skills/<skill>`. */
	source: string;
}

export class SkillPlanError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SkillPlanError";
	}
}

/**
 * Preferred mechanism per harness, with the reason. `symlink` is downgraded to `copy`
 * at plan time when the harness's Environment reports `followExternalSymlinks() === false`.
 */
export const SKILL_MECHANISMS: Record<HarnessId, { mechanism: Exposure; reason: string }> = {
	claude: {
		mechanism: "symlink",
		reason:
			"Per harness docs, Claude Code loads ~/.claude/skills and follows links, so one link per skill keeps a single physical copy. Load proof is the executor child's job (spec section Skills).",
	},
	codex: {
		mechanism: "native-shared",
		reason:
			"Per harness docs, Codex reads ~/.agents/skills directly; nothing to create. Load proof is the executor child's job (spec section Skills).",
	},
	opencode: {
		mechanism: "native-shared",
		reason:
			"Per harness docs, OpenCode reads ~/.agents/skills directly; load proof is the executor child's job (spec section Skills). Note OpenCode also scans ~/.claude/skills, so the Claude symlinks may make it see a skill twice.",
	},
	pi: {
		mechanism: "symlink",
		reason:
			"PiEnvironment.followExternalSymlinks() is false. That governs ai-sync's own sync walker (a symlink under Pi's config dir would not be synced or verified), not Pi's runtime, so the plan downgrades to copy. A copy costs a second physical copy and risks drift: the executor child must refresh and drift-check copies.",
	},
};

const HARNESS_ORDER = HarnessId.options;

/**
 * Skill names for one source: `names` when present, else the item `id`
 * (a source without `names` is a single skill called by its id).
 */
function skillNames(id: string, names: string[] | undefined): string[] {
	return names ?? [id];
}

function assertSafeName(name: string, root: string): string {
	const source = path.join(root, name);
	// Defense in depth: the regex already forbids separators and dots-first names.
	if (!ITEM_ID_RE.test(name) || path.relative(root, source) !== name) {
		throw new SkillPlanError(`invalid skill name ${JSON.stringify(name)}: must be a plain name`);
	}
	return source;
}

function expandHarnesses(targets: readonly string[]): HarnessId[] {
	const wanted = new Set<string>(targets.includes("all") ? HARNESS_ORDER : targets);
	return HARNESS_ORDER.filter((h) => wanted.has(h));
}

function mechanismFor(harness: HarnessId, env: Environment): Exposure {
	const preferred = SKILL_MECHANISMS[harness].mechanism;
	if (preferred === "symlink" && env.followExternalSymlinks?.() === false) return "copy";
	return preferred;
}

/**
 * Home coupling: `source` and native-shared targets derive from `home`, while symlink/copy
 * targets come from `env.getConfigDir()` (process env), so callers must pass the same home
 * the environments resolve against.
 *
 * Plan how every policy skill is exposed to each harness it lists.
 * A listed harness with no matching Environment throws (the caller gave an incomplete
 * environment set; silently skipping would hide a skill from a harness). The same
 * skill name from any two sources (or twice from one) throws, since all
 * harnesses share one physical dir per name.
 */
export function planSkillExposure(
	p: Policy,
	home: string,
	envs: readonly Environment[],
): SkillPlanEntry[] {
	const root = path.join(home, ".agents", "skills");
	const plan: SkillPlanEntry[] = [];
	const owners = new Map<string, string>();
	for (const s of p.skills) {
		const harnesses = expandHarnesses(s.harnesses);
		for (const name of skillNames(s.id, s.names)) {
			const source = assertSafeName(name, root);
			const owner = owners.get(name);
			if (owner !== undefined) {
				throw new SkillPlanError(
					`skill ${name} is provided by both ${owner} and ${s.id}: one physical copy per name`,
				);
			}
			owners.set(name, s.id);
			for (const harness of harnesses) {
				const env = envs.find((e) => e.id === harness);
				if (!env) throw new SkillPlanError(`no environment for harness ${harness} (skill ${name})`);
				const mechanism = mechanismFor(harness, env);
				const target =
					mechanism === "native-shared" ? source : path.join(env.getConfigDir(), "skills", name);
				plan.push({ harness, skill: name, mechanism, target, source });
			}
		}
	}
	return plan;
}
