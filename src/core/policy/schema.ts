import { z } from "zod";

/**
 * Typed model of the cross-harness policy source (`policy/` in the sync repo).
 * See docs/specs/2026-11-30-cross-harness-policy-design.md (§The policy source).
 *
 * Every item carries a stable `id` and `provenance` so ingest can recognise
 * re-appended blocks and tombstones can suppress deleted items. Secrets are never
 * representable: MCP env entries are variable NAMES, and URLs may not embed
 * credentials.
 */

/** Harnesses the policy renders to. Antigravity is intentionally not a target. */
export const HarnessId = z.enum(["claude", "codex", "opencode", "pi"]);
export type HarnessId = z.infer<typeof HarnessId>;

/** A harness list entry: a specific harness or `all`. */
export const HarnessTarget = HarnessId.or(z.literal("all"));
export type HarnessTarget = z.infer<typeof HarnessTarget>;

export const OsId = z.enum(["darwin", "linux", "win32"]);
export type OsId = z.infer<typeof OsId>;

const nonEmpty = z.string().refine((s) => s.trim().length > 0, { message: "must not be empty" });

/** Where an item came from: `import:<harness>`, `import:agent-rules`, `ingest:<harness>:<host>`. */
export const Provenance = z.strictObject({
	source: nonEmpty,
	machine: nonEmpty.optional(),
	addedAt: z.iso.datetime({ offset: true }),
});
export type Provenance = z.infer<typeof Provenance>;

/** Shape of every item id (and of skill names, which become directory names). */
export const ITEM_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

const ItemId = z.string().regex(ITEM_ID_RE, {
	message: "id must match ^[a-z0-9][a-z0-9._-]*$",
});

const itemShape = { id: ItemId, provenance: Provenance };

const Harnesses = z.array(HarnessTarget).min(1);

/** Frontmatter of `policy/rules/*.md`. */
export const RuleFrontmatter = z.strictObject({
	...itemShape,
	harnesses: Harnesses,
	os: z.array(OsId).optional(),
});
export type RuleFrontmatter = z.infer<typeof RuleFrontmatter>;

/** A rule fragment: parsed frontmatter plus its markdown body. */
export const Rule = z.strictObject({ frontmatter: RuleFrontmatter, body: z.string() });
export type Rule = z.infer<typeof Rule>;

export const FloorRuleKind = z.enum(["rm-root", "force-push-main", "ssh-destructive"]);

/** A deny-floor rule that must hold in every harness, beating the allow list. */
export const FloorRule = z.strictObject({
	...itemShape,
	kind: FloorRuleKind,
	pattern: nonEmpty,
});
export type FloorRule = z.infer<typeof FloorRule>;

/** `permissions.yaml`: union allow list, deny floor, autonomy posture. */
export const Permissions = z.strictObject({
	posture: z.literal("no-prompts"),
	allow: z.array(nonEmpty).default([]),
	denyFloor: z
		.array(FloorRule)
		.default([])
		.refine((rules) => new Set(rules.map((r) => r.id)).size === rules.length, {
			message: "denyFloor ids must be unique",
		}),
});
export type Permissions = z.infer<typeof Permissions>;

/** Environment variable NAME (never a value). */
export const EnvName = z.string().regex(/^[A-Z][A-Z0-9_]*$/, {
	message: "env entries must be variable NAMES matching ^[A-Z][A-Z0-9_]*$, never values",
});

function hasCredentials(url: string): boolean {
	try {
		const u = new URL(url);
		return u.username !== "" || u.password !== "";
	} catch {
		return false;
	}
}

const noCredentials = (url: string): boolean => !hasCredentials(url);

/** One server in `mcp.yaml`. `env` lists names only; values resolve from the secret store. */
export const McpServer = z
	.strictObject({
		...itemShape,
		transport: z.enum(["stdio", "http", "sse"]),
		command: nonEmpty.optional(),
		args: z.array(z.string()).optional(),
		url: z.url().refine(noCredentials, { message: "url must not embed credentials" }).optional(),
		env: z.array(EnvName).default([]),
	})
	.superRefine((s, ctx) => {
		if (s.transport === "stdio") {
			if (s.command === undefined) {
				ctx.addIssue({ code: "custom", path: ["command"], message: "stdio requires command" });
			}
			if (s.url !== undefined) {
				ctx.addIssue({ code: "custom", path: ["url"], message: "stdio must not set url" });
			}
		} else {
			if (s.url === undefined) {
				ctx.addIssue({ code: "custom", path: ["url"], message: `${s.transport} requires url` });
			}
			if (s.command !== undefined) {
				ctx.addIssue({
					code: "custom",
					path: ["command"],
					message: `${s.transport} must not set command`,
				});
			}
		}
	});
export type McpServer = z.infer<typeof McpServer>;

/** One skill source in `skills.yaml`: a git repo or a local path, installed for some harnesses. */
export const SkillSource = z.strictObject({
	...itemShape,
	kind: z.enum(["git", "path"]),
	location: nonEmpty.refine(noCredentials, { message: "location must not embed credentials" }),
	ref: nonEmpty.optional(),
	names: z.array(nonEmpty).optional(),
	harnesses: Harnesses,
});
export type SkillSource = z.infer<typeof SkillSource>;

export const HookEvent = z.enum(["session_start", "pre_tool", "post_tool", "stop", "user_prompt"]);
export type HookEvent = z.infer<typeof HookEvent>;

/** A capability a hook needs and a machine offers, e.g. `service:herdr-7878`. */
export const Capability = z.string().regex(/^[a-z][a-z0-9-]*:[A-Za-z0-9._-]+$/, {
	message: "capability must look like service:<name>",
});

/** Abstract hook in `hooks.yaml`: event + command + optional matcher. */
export const HookDef = z.strictObject({
	...itemShape,
	event: HookEvent,
	command: nonEmpty,
	matcher: nonEmpty.optional(),
	/** Capabilities a machine must list in `provides` for this hook to render there. */
	requires: z.array(Capability).min(1).optional(),
	harnesses: Harnesses.default(["all"]),
	/** `pending` = ingested from a local config and quarantined: renders nowhere until accepted. */
	status: z.enum(["active", "pending"]).default("active"),
});
export type HookDef = z.infer<typeof HookDef>;

/** `machines/<hostname>.yaml`: per-machine render variables and hook gates. */
export const MachineFile = z.strictObject({
	hostname: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, { message: "invalid hostname" }),
	variables: z
		.record(
			z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, { message: "invalid variable name" }),
			z.string(),
		)
		.default({}),
	/** Hook id -> enabled on this machine (e.g. local-service hooks). Absent means enabled. */
	hooks: z.record(ItemId, z.boolean()).default({}),
	/** Capabilities this machine offers (matched against a hook's `requires`). */
	provides: z.array(Capability).optional(),
	harnesses: z.array(HarnessId).optional(),
});
export type MachineFile = z.infer<typeof MachineFile>;

/** Written when an item is deleted so an installer re-appending it is ignored. */
export const Tombstone = z.strictObject({
	id: ItemId,
	contentHash: z.string().regex(/^[0-9a-f]{64}$/, { message: "contentHash must be sha256 hex" }),
	deletedAt: z.iso.datetime({ offset: true }),
	machine: nonEmpty,
});
export type Tombstone = z.infer<typeof Tombstone>;

/** Whole loaded policy; the model every renderer consumes. */
export const Policy = z.strictObject({
	rules: z.array(Rule),
	permissions: Permissions,
	mcp: z.array(McpServer),
	skills: z.array(SkillSource),
	hooks: z.array(HookDef),
	machines: z.array(MachineFile),
	tombstones: z.array(Tombstone),
});
export type Policy = z.infer<typeof Policy>;

/** A policy item a harness cannot express; reported, not failed. */
export interface Unsupported {
	harness: HarnessId;
	id: string;
	reason: string;
}
