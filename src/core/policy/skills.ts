import * as path from "node:path";
import type { Environment } from "../environment.js";
import { HarnessId, type Policy } from "./schema.js";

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
			"Claude Code only scans ~/.claude/skills and follows links, so one link per skill keeps a single physical copy.",
	},
	codex: {
		mechanism: "native-shared",
		reason: "Codex reads ~/.agents/skills directly; nothing to create.",
	},
	opencode: {
		mechanism: "native-shared",
		reason: "OpenCode reads ~/.agents/skills directly; nothing to create.",
	},
	pi: {
		mechanism: "symlink",
		reason:
			"Pi would accept a link, but PiEnvironment.followExternalSymlinks() is false (a tampered link must not pull outside files into a sync), so a link is invisible to sync and the plan downgrades to copy.",
	},
};

const HARNESS_ORDER = HarnessId.options;
const SKILL_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Skill names for one source: `names` when present, else the item `id`
 * (a source without `names` is a single skill called by its id).
 */
function skillNames(id: string, names: string[] | undefined): string[] {
	return names ?? [id];
}

function assertSafeName(name: string, root: string): string {
	const source = path.join(root, name);
	const rel = path.relative(root, source);
	if (
		!SKILL_NAME.test(name) ||
		name.includes("..") ||
		rel !== name ||
		rel.startsWith("..") ||
		path.isAbsolute(rel)
	) {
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
 * Plan how every policy skill is exposed to each harness it lists.
 * A listed harness with no matching Environment throws (the caller gave an incomplete
 * environment set; silently skipping would hide a skill from a harness). The same
 * skill name from two sources for one harness also throws.
 */
export function planSkillExposure(
	p: Policy,
	home: string,
	envs: readonly Environment[],
): SkillPlanEntry[] {
	const root = path.join(home, ".agents", "skills");
	const plan: SkillPlanEntry[] = [];
	const seen = new Set<string>();
	for (const s of p.skills) {
		const harnesses = expandHarnesses(s.harnesses);
		for (const name of skillNames(s.id, s.names)) {
			const source = assertSafeName(name, root);
			for (const harness of harnesses) {
				const env = envs.find((e) => e.id === harness);
				if (!env) throw new SkillPlanError(`no environment for harness ${harness} (skill ${name})`);
				const key = `${harness}\0${name}`;
				if (seen.has(key)) throw new SkillPlanError(`duplicate skill ${name} for ${harness}`);
				seen.add(key);
				const mechanism = mechanismFor(harness, env);
				const target =
					mechanism === "native-shared" ? source : path.join(env.getConfigDir(), "skills", name);
				plan.push({ harness, skill: name, mechanism, target, source });
			}
		}
	}
	return plan;
}
