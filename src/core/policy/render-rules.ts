import type { HarnessId, MachineFile, Policy, Rule } from "./schema.js";

/** Raised when rules cannot be rendered safely; never yields partial output. */
export class RenderError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RenderError";
	}
}

export interface RenderedFile {
	harness: HarnessId;
	/** Target file name relative to the harness config dir. */
	relPath: string;
	/** Complete rendered rules: marker-wrapped fragments only, no extra header. */
	content: string;
}

export interface RenderRulesContext {
	home: string;
	os: NodeJS.Platform;
}

/** Claude reads CLAUDE.md; Codex, OpenCode and Pi read AGENTS.md. */
export function rulesTargetFor(h: HarnessId): string {
	return h === "claude" ? "CLAUDE.md" : "AGENTS.md";
}

const VAR_PATTERN = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
const MARKER_PATTERN = /<!--\s*\/?ai-sync:rule\b/;

function applies(rule: Rule, harness: HarnessId, os: NodeJS.Platform): boolean {
	const { harnesses, os: oses } = rule.frontmatter;
	if (!harnesses.includes("all") && !harnesses.includes(harness)) return false;
	return oses === undefined || (oses as string[]).includes(os);
}

/** Single pass: substituted values are literal and never re-scanned. */
function substitute(id: string, text: string, vars: Readonly<Record<string, string>>): string {
	return text.replace(VAR_PATTERN, (_m, name: string) => {
		const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
		if (value === undefined) {
			throw new RenderError(`rule "${id}" uses unknown variable {{${name}}}`);
		}
		return value;
	});
}

function normalizeBody(body: string): string {
	return body.replace(/\r\n?/g, "\n").trim();
}

/** Heading-only paragraphs (e.g. a repeated "## Notes") are structure, not rule text. */
function isHeadingOnly(paragraph: string): boolean {
	return paragraph.split("\n").every((l) => /^\s*#{1,6}(\s|$)/.test(l));
}

function paragraphKey(paragraph: string): string {
	return paragraph.replace(/\s+/g, " ").trim().toLowerCase();
}

function assertNoDuplicateParagraphs(parts: ReadonlyArray<{ id: string; body: string }>): void {
	const seen = new Map<string, string>();
	for (const { id, body } of parts) {
		for (const paragraph of body.split(/\n[ \t]*\n/)) {
			const key = paragraphKey(paragraph);
			if (key === "" || isHeadingOnly(paragraph.trim())) continue;
			const first = seen.get(key);
			if (first !== undefined) {
				const excerpt = key.length > 60 ? `${key.slice(0, 57)}...` : key;
				throw new RenderError(`duplicate paragraph in rules "${first}" and "${id}": "${excerpt}"`);
			}
			seen.set(key, id);
		}
	}
}

/**
 * Renders the rule fragments that apply to `harness` on `ctx.os` into one file.
 * Each fragment is wrapped in `<!-- ai-sync:rule <id> -->` markers so a later apply
 * step can own exactly these regions and leave other file content untouched.
 * Variables: `{{HOME}}` (ctx.home) plus the current machine's `variables`.
 */
export function renderRules(
	policy: Policy,
	harness: HarnessId,
	machine: MachineFile | null,
	ctx: RenderRulesContext,
): RenderedFile {
	const vars: Record<string, string> = { HOME: ctx.home, ...machine?.variables };
	const parts = policy.rules
		.filter((r) => applies(r, harness, ctx.os))
		.map((r) => {
			const id = r.frontmatter.id;
			const raw = normalizeBody(r.body);
			if (MARKER_PATTERN.test(raw)) {
				throw new RenderError(`rule "${id}" body contains an ai-sync:rule marker`);
			}
			return { id, body: substitute(id, raw, vars) };
		});
	assertNoDuplicateParagraphs(parts);
	const blocks = parts.map(
		({ id, body }) => `<!-- ai-sync:rule ${id} -->\n${body}\n<!-- /ai-sync:rule -->`,
	);
	return {
		harness,
		relPath: rulesTargetFor(harness),
		content: blocks.length === 0 ? "" : `${blocks.join("\n\n")}\n`,
	};
}
