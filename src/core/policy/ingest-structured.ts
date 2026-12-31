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
	/** Hooks refused by the secret scan, as `<event> refused hook <k>: <ruleId>` (k counts that event's refused hooks); never the command, a value or a command-derived id. */
	refused: string[];
	/** Allow entries refused by the secret scan, as `allow entry #<n>: <ruleId>`; never the entry text. */
	refusedAllow: string[];
	/** MCP server ids whose `args` hold a secret or were not scanned; never the args. */
	refusedMcp: string[];
	/** Harnesses whose local-only MCP servers render keeps because ingest is held or refused them. */
	retainedMcp: HarnessId[];
	/** True when ingest is held or refused a server: renderers keep every local MCP server. */
	heldMcp: boolean;
}

/** `harnesses` limits ingest to the files of those harnesses. */
export interface IngestOptions {
	harnesses?: readonly HarnessId[];
}

export interface StructuredReport {
	added: { allow: number; mcp: number; hooks: number };
	/** Human lines for the operator: rejected allows, held MCP ingest, and every ingested hook. */
	lines: string[];
	/** The lines that repeat unchanged on every apply (everything but pending-hook lines). */
	repeatable: string[];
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

async function planAllow(
	policy: Policy,
	entries: string[],
): Promise<Pick<StructuredPlan, "allow" | "rejected" | "refusedAllow">> {
	const known = new Set(policy.permissions.allow.map((e) => e.trim()));
	const floor = floorFor(policy);
	const cands: string[] = [];
	for (const raw of entries) {
		const entry = raw.trim();
		if (entry === "" || known.has(entry)) continue;
		known.add(entry);
		cands.push(entry);
	}
	// Scan every candidate (floor-overlapping ones too) so a rejected entry never echoes a secret.
	const bad = await scanRefusals(cands);
	const ok = cands.filter((_, i) => !bad.has(i));
	return {
		allow: ok.filter((e) => !overlapsFloor(e, floor)),
		rejected: ok.filter((e) => overlapsFloor(e, floor)),
		refusedAllow: [...bad].map(([i, rule]) => `allow entry #${i + 1}: ${rule}`),
	};
}

/**
 * Scans each text as its own file keyed by position. Returns position -> ruleId for findings;
 * scanner-skipped (oversized) texts are refused as `unscanned`: never ingest what was not checked.
 */
async function scanRefusals(texts: string[]): Promise<Map<number, string>> {
	const bad = new Map<number, string>();
	if (texts.length === 0) return bad;
	const scan = await scanForSecrets(texts.map((content, i) => ({ path: String(i), content })));
	for (const f of scan.findings) bad.set(Number(f.path), f.ruleId);
	for (const i of scan.skipped) bad.set(Number(i), "unscanned");
	return new Map([...bad].sort(([a], [b]) => a - b));
}

export async function planMcp(
	policy: Policy,
	home: string,
	host: string,
	opts: IngestOptions = {},
): Promise<Pick<StructuredPlan, "mcp" | "secrets" | "held" | "refusedMcp" | "retainedMcp">> {
	const imported = await importMcp(home, opts);
	const policyIds = new Set(policy.mcp.map((s) => s.id));
	const retainedOn = (ids: string[]): HarnessId[] =>
		ALL.filter((h) =>
			ids.some(
				(id) =>
					!policyIds.has(id) &&
					Object.hasOwn(imported.harnessesOf, id) &&
					imported.harnessesOf[id]?.includes(h),
			),
		);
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
	if (held.length > 0) {
		return {
			mcp: [],
			secrets,
			held,
			refusedMcp: [],
			retainedMcp: retainedOn(Object.keys(imported.harnessesOf)),
		};
	}
	const known = new Set(policy.mcp.map((s) => s.id));
	const fresh = imported.servers.filter((s) => !known.has(s.id) && alive(s, policy));
	// Keyed by position; the id is not derived from args, so a refused server is listed by id only.
	const bad = await scanRefusals(fresh.map((s) => (s.args ?? []).join("\n")));
	const mcp = fresh
		.filter((_, i) => !bad.has(i))
		.map((s) => ({
			...s,
			provenance: {
				...s.provenance,
				source: ingestSource(s.provenance.source, host),
				machine: host,
			},
		}));
	const refusedIds = [...bad.keys()].map((i) => fresh[i]?.id ?? "");
	return {
		mcp,
		secrets,
		held,
		refusedMcp: refusedIds,
		retainedMcp: retainedOn(refusedIds),
	};
}

async function planHooks(
	policy: Policy,
	home: string,
	host: string,
	opts: IngestOptions = {},
): Promise<Pick<StructuredPlan, "hooks" | "refused">> {
	// Hook import reads Claude only; a scope on another harness reads nothing.
	if (opts.harnesses && !opts.harnesses.includes("claude")) return { hooks: [], refused: [] };
	const known = new Set(policy.hooks.map((h) => h.id));
	// importHooks reads Claude only and skips marked (rendered) hooks. The source harness already
	// runs the original, so the ingested copy targets the others (no double run in Claude).
	const others = ALL.filter((h) => h !== "claude");
	const fresh = (await importHooks(home)).hooks.filter((h) => !known.has(h.id) && alive(h, policy));
	// Keyed by position: ids derive from the command, so a refused hook is never named by id.
	const bad = await scanRefusals(fresh.map((h) => `${h.command}\n${h.matcher ?? ""}`));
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
	// Numbered per event among that event's refused hooks, so an unrelated hook never shifts a label.
	const perEvent = new Map<string, number>();
	const refused = [...bad].map(([i, rule]) => {
		const event = fresh[i]?.event ?? "hook";
		const k = (perEvent.get(event) ?? 0) + 1;
		perEvent.set(event, k);
		return `${event} refused hook ${k}: ${rule}`;
	});
	return { hooks, refused };
}

export async function planStructuredIngest(
	policy: Policy,
	home: string,
	host: string,
	opts: IngestOptions = {},
): Promise<StructuredPlan> {
	const perms = await importPermissions(home, opts);
	const mcp = await planMcp(policy, home, host, opts);
	return {
		...(await planAllow(policy, perms.allow)),
		...mcp,
		...(await planHooks(policy, home, host, opts)),
		heldMcp: keepsLocalMcp(mcp),
	};
}

/** Refused or held MCP servers exist only locally, so renderers must keep local servers. */
export const keepsLocalMcp = (m: Pick<StructuredPlan, "held" | "refusedMcp">): boolean =>
	m.held.length > 0 || m.refusedMcp.length > 0;

export const hasStructured = (p: StructuredPlan): boolean =>
	p.allow.length + p.mcp.length + p.hooks.length > 0;

export function structuredReport(p: StructuredPlan): StructuredReport | null {
	const repeatable = [
		...p.rejected.map((e) => `Ingest rejected allow entry (overlaps the deny floor): ${e}`),
		...p.held.map((h) => `MCP ingest held: ${h}`),
		...(p.heldMcp && p.retainedMcp.length > 0
			? [`MCP servers kept as local-only on ${p.retainedMcp.join(", ")} while ingest is held`]
			: []),
		...p.secrets.map((n) => `  inline secret (not read): ${n}`),
		...p.refusedAllow.map(
			(r) => `Ingest refused allow entry (entry holds a secret; value not shown) ${r}`,
		),
		...p.refusedMcp.map(
			(id) => `Ingest refused MCP server ${id} (args hold a secret; value not shown)`,
		),
		...p.refused.map((r) => `Ingest refused hook (command holds a secret; value not shown) ${r}`),
	];
	const lines = [
		...repeatable,
		...p.hooks.map(
			(h) =>
				`Ingested hook ${h.id} (${h.event}) is PENDING (renders nowhere); review, then run \`ai-sync policy accept-hook ${h.id}\`: ${h.command}`,
		),
	];
	if (lines.length === 0 && !hasStructured(p)) return null;
	return {
		added: { allow: p.allow.length, mcp: p.mcp.length, hooks: p.hooks.length },
		lines,
		repeatable,
	};
}
