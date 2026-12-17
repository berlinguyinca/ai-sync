import { scanForSecrets } from "../secret-scan.js";
import { toSecretName } from "../secrets/migrate-inline.js";
import { importHooks } from "./hooks.js";
import { hashText, isTombstoned } from "./identity.js";
import { importPermissions } from "./import-permissions.js";
import { importMcp } from "./mcp.js";
import { overlapsFloor } from "./permissions.js";
import {
	type FloorRule,
	FloorRuleKind,
	type HarnessId,
	type HookDef,
	type McpServer,
	type Policy,
} from "./schema.js";

/**
 * Structured ingest (spec §Ingest): unknown allow entries, MCP servers and hooks in local harness
 * configs are added to the policy with provenance. Allow entries overlapping the deny floor
 * (policy floor plus built-in kinds) are rejected. MCP ingest is held while any inline secret
 * (reported by NAME only), conflict or unmapped entry exists, since the MCP renderers replace
 * each harness's server list whole. Hook commands are verbatim, listed for review, never trusted.
 * Allow entries have no id, so tombstones apply to MCP servers and hooks only.
 */

export interface StructuredPlan {
	allow: string[];
	mcp: McpServer[];
	hooks: HookDef[];
	rejected: string[];
	secrets: string[];
	held: string[];
	/** Hooks refused by the secret scan, as `<event> hook #<n>: <ruleId>`; never the command, a value or a command-derived id. */
	refused: string[];
}

export interface StructuredReport {
	added: { allow: number; mcp: number; hooks: number };
	/** Human lines for the operator: rejected allows, held MCP ingest, and every ingested hook. */
	lines: string[];
}

const ALL: HarnessId[] = ["claude", "codex", "opencode", "pi"];
const BUILTIN_FLOOR: FloorRule[] = FloorRuleKind.options.map((kind) => ({
	id: kind,
	kind,
	pattern: kind,
	provenance: { source: "builtin", addedAt: "2026-01-01T00:00:00Z" },
}));

function floorFor(policy: Policy): FloorRule[] {
	const have = new Set(policy.permissions.denyFloor.map((r) => r.kind));
	return [...policy.permissions.denyFloor, ...BUILTIN_FLOOR.filter((r) => !have.has(r.kind))];
}

export function itemHash(item: HookDef | McpServer): string {
	return hashText(JSON.stringify({ ...item, provenance: undefined, status: undefined }));
}

const ingestSource = (source: string, host: string): string =>
	`ingest:${source.replace(/^import:/, "")}:${host}`;

const alive = (item: HookDef | McpServer, policy: Policy): boolean =>
	!isTombstoned({ id: item.id, contentHash: itemHash(item), via: "marker" }, policy.tombstones);

function planAllow(policy: Policy, entries: string[]): Pick<StructuredPlan, "allow" | "rejected"> {
	const known = new Set(policy.permissions.allow.map((e) => e.trim()));
	const floor = floorFor(policy);
	const out: Pick<StructuredPlan, "allow" | "rejected"> = { allow: [], rejected: [] };
	for (const raw of entries) {
		const entry = raw.trim();
		if (entry === "" || known.has(entry)) continue;
		known.add(entry);
		(overlapsFloor(entry, floor) ? out.rejected : out.allow).push(entry);
	}
	return out;
}

export async function planMcp(
	policy: Policy,
	home: string,
	host: string,
): Promise<Pick<StructuredPlan, "mcp" | "secrets" | "held">> {
	const imported = await importMcp(home);
	const secrets = [
		...new Set(imported.inlineSecrets.map((s) => toSecretName(s.server, s.key))),
	].sort();
	const held = [
		...(secrets.length > 0
			? ["inline MCP secrets found; run `ai-sync policy import --move-secrets`"]
			: []),
		...(imported.conflicts.length > 0
			? [`${imported.conflicts.length} conflicting server definition(s)`]
			: []),
		...(imported.unmapped.length > 0
			? [`${imported.unmapped.length} MCP entr(ies) not mappable`]
			: []),
	];
	if (held.length > 0) return { mcp: [], secrets, held };
	const known = new Set(policy.mcp.map((s) => s.id));
	const mcp = imported.servers
		.filter((s) => !known.has(s.id) && alive(s, policy))
		.map((s) => ({
			...s,
			provenance: {
				...s.provenance,
				source: ingestSource(s.provenance.source, host),
				machine: host,
			},
		}));
	return { mcp, secrets, held };
}

async function planHooks(
	policy: Policy,
	home: string,
	host: string,
): Promise<Pick<StructuredPlan, "hooks" | "refused">> {
	const known = new Set(policy.hooks.map((h) => h.id));
	// importHooks reads Claude only and skips marked (rendered) hooks. The source harness already
	// runs the original, so the ingested copy targets the others (no double run in Claude).
	const others = ALL.filter((h) => h !== "claude");
	const fresh = (await importHooks(home)).hooks.filter((h) => !known.has(h.id) && alive(h, policy));
	const scan = await scanForSecrets(
		fresh.map((h, i) => ({ path: String(i), content: `${h.command}\n${h.matcher ?? ""}` })),
	);
	// Keyed by position: ids derive from the command, so a refused hook is never named by id.
	const bad = new Map<number, string>();
	for (const f of scan.findings) bad.set(Number(f.path), f.ruleId);
	// Scanner-skipped (oversized) commands are refused too: never ingest what was not checked.
	for (const i of scan.skipped) bad.set(Number(i), "unscanned");
	const hooks = fresh
		.filter((_, i) => !bad.has(i))
		.map((h) => ({
			...h,
			harnesses: others,
			status: "pending" as const,
			provenance: {
				...h.provenance,
				source: ingestSource(h.provenance.source, host),
				machine: host,
			},
		}));
	const refused = [...bad]
		.sort(([a], [b]) => a - b)
		.map(([i, rule]) => `${fresh[i]?.event ?? "hook"} hook #${i + 1}: ${rule}`);
	return { hooks, refused };
}

export async function planStructuredIngest(
	policy: Policy,
	home: string,
	host: string,
): Promise<StructuredPlan> {
	const perms = await importPermissions(home);
	return {
		...planAllow(policy, perms.allow),
		...(await planMcp(policy, home, host)),
		...(await planHooks(policy, home, host)),
	};
}

export const hasStructured = (p: StructuredPlan): boolean =>
	p.allow.length + p.mcp.length + p.hooks.length > 0;

export function structuredReport(p: StructuredPlan): StructuredReport | null {
	const lines = [
		...p.rejected.map((e) => `Ingest rejected allow entry (overlaps the deny floor): ${e}`),
		...p.held.map((h) => `MCP ingest held: ${h}`),
		...p.secrets.map((n) => `  inline secret (not read): ${n}`),
		...p.refused.map((r) => `Ingest refused hook (command holds a secret; value not shown) ${r}`),
		...p.hooks.map(
			(h) =>
				`Ingested hook ${h.id} (${h.event}) is PENDING (renders nowhere); review, then run \`ai-sync policy accept-hook ${h.id}\`: ${h.command}`,
		),
	];
	if (lines.length === 0 && !hasStructured(p)) return null;
	return {
		added: { allow: p.allow.length, mcp: p.mcp.length, hooks: p.hooks.length },
		lines,
	};
}
