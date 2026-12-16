import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { type ForeignFile, key, knownParagraphs, readIfExists } from "./apply.js";
import { blockBody, Fences, hashText, identify, isTombstoned, tombstone } from "./identity.js";
import { scanMarkdown } from "./merge-markdown.js";
import { RenderError, type RenderedFile, renderRules } from "./render-rules.js";
import type { HarnessId, MachineFile, Policy, Rule, Tombstone } from "./schema.js";

/**
 * Ingest (spec §Ingest): text found in a generated rules file that the policy did not produce
 * becomes policy source instead of being refused or overwritten. Planning is pure and fail-closed:
 * any ambiguity returns a conflict and nothing is persisted. Files on disk are never rewritten.
 */

export interface IngestResult {
	added: string[];
	updated: string[];
	tombstoned: string[];
}

export interface IngestContext {
	dirs: Record<HarnessId, string>;
	ledger: Ledger;
	host: string;
	machine: MachineFile | null;
	home: string;
	os: NodeJS.Platform;
	now?: Date;
}

export interface IngestPlan extends IngestResult {
	/** Fragments to write (added or updated) and ids of fragments to remove. */
	changed: Rule[];
	deleted: string[];
	tombstones: Tombstone[];
	conflicts: ForeignFile[];
	/** Foreign text that was handled (ingested, already known, tombstoned): not "foreign" anymore. */
	absorbed: { paragraphs: Set<string>; blockIds: Set<string> };
}

/** What `apply` last wrote: file path -> rule id -> hash of the rendered body. */
export type Ledger = Record<string, Record<string, string>>;
const LedgerFile = z.record(z.string(), z.record(z.string(), z.string()));

export async function readLedger(file: string): Promise<Ledger> {
	const raw = await readIfExists(file);
	return raw === null ? {} : LedgerFile.parse(JSON.parse(raw));
}

export async function writeLedger(file: string, ledger: Ledger): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.tmp`;
	await fs.writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
	await fs.rename(tmp, file);
}

/** Rule id -> body hash for every block of rendered content. */
export function ledgerEntry(content: string): Record<string, string> {
	const blocks = scanMarkdown(content, "rendered rules").blocks;
	return Object.fromEntries(blocks.map((b) => [b.id, hashText(b.body)]));
}

const BEGIN_LINE = /^<!--\s*BEGIN\s+(\S(?:.*\S)?)\s*-->$/;
const END_LINE = /^<!--\s*END\s+(\S(?:.*\S)?)\s*-->$/;
const VAR = /\{\{[A-Za-z_]/;
const PARA_SPLIT = /\n[ \t]*\n/;
const isHeadingOnly = (p: string): boolean =>
	p.split("\n").every((l) => /^\s*#{1,6}(\s|$)/.test(l));
const hasEnd = (p: string, name: string): boolean =>
	p.split("\n").some((l) => END_LINE.exec(l.trim())?.[1] === name);

/**
 * Splits the text outside marker blocks into ingest units, as exact slices of `text`: a
 * BEGIN/END installer block, a heading plus the paragraph after it, a code fence containing
 * blank lines, or a single paragraph. Returns null when units cannot be isolated.
 */
function units(text: string, paras: string[]): string[] | null {
	const out: string[] = [];
	const fence = new Fences();
	let cur: { start: number; end: number } | null = null;
	let endName: string | null = null;
	let cursor = 0;
	for (const p of paras) {
		const start = text.indexOf(p, cursor);
		if (start < 0) return null;
		cursor = start + p.length;
		const wasFenced = fence.isOpen;
		for (const line of p.split("\n")) fence.inFence(line);
		cur = cur === null ? { start, end: cursor } : { start: cur.start, end: cursor };
		let complete: boolean;
		if (endName !== null) {
			complete = !fence.isOpen && hasEnd(p, endName);
			if (complete) endName = null;
		} else if (fence.isOpen) complete = false;
		else if (wasFenced) complete = true;
		else {
			const begin = BEGIN_LINE.exec(p.split("\n")[0]?.trim() ?? "")?.[1];
			if (begin !== undefined && !hasEnd(p, begin)) endName = begin;
			complete = begin !== undefined ? endName === null : !isHeadingOnly(p);
		}
		if (complete) {
			out.push(text.slice(cur.start, cur.end));
			cur = null;
		}
	}
	if (endName !== null || fence.isOpen) return null;
	if (cur !== null) out.push(text.slice(cur.start, cur.end));
	return out;
}

interface Candidate {
	id: string;
	hash: string;
	body: string;
	/** Raw outside paragraphs (loose text) or the marker id (a stray rule block). */
	paragraphs: string[];
	blockId?: string;
}

class Planner {
	readonly rules: Map<string, Rule>;
	readonly changedIds = new Set<string>();
	readonly deleted = new Set<string>();
	readonly tombstones: Tombstone[] = [];
	readonly conflicts: ForeignFile[] = [];
	readonly result: IngestResult = { added: [], updated: [], tombstoned: [] };
	readonly absorbed = { paragraphs: new Set<string>(), blockIds: new Set<string>() };
	private readonly acted = new Map<string, string>();
	private readonly known: Set<string>;
	private readonly now: Date;

	constructor(
		readonly policy: Policy,
		rendered: readonly RenderedFile[],
		readonly ctx: IngestContext,
	) {
		this.rules = new Map(policy.rules.map((r) => [r.frontmatter.id, r]));
		this.known = knownParagraphs(policy, rendered);
		this.now = ctx.now ?? new Date();
	}

	conflict(file: string, reason: string): undefined {
		this.conflicts.push({ path: file, firstLine: `cannot ingest: ${reason}` });
		return undefined;
	}

	/** One action per rule id per run; two files disagreeing is a conflict. */
	private act(file: string, id: string, action: string): boolean {
		const prior = this.acted.get(id);
		if (prior !== undefined && prior !== action) {
			this.conflict(file, `rule ${id} was changed two different ways in one run`);
			return false;
		}
		this.acted.set(id, action);
		return prior === undefined;
	}

	private put(rule: Rule, bucket: string[]): void {
		this.rules.set(rule.frontmatter.id, rule);
		this.changedIds.add(rule.frontmatter.id);
		const id = rule.frontmatter.id;
		if (!this.result.added.includes(id) && !bucket.includes(id)) bucket.push(id);
	}

	/** A rendered block whose text differs from what policy renders. */
	ownedBlock(file: string, id: string, disk: string, rendered: string): undefined {
		const d = hashText(disk);
		if (d === hashText(rendered)) return;
		const last = this.ctx.ledger[file]?.[id];
		// No apply record (first run on this machine, or a rule new since the last apply): the block
		// cannot be attributed to a hand edit, so it is treated as stale and re-rendered. writeOwned
		// backs the old text up, so nothing is lost; a hand edit made before the first apply is
		// recoverable from that backup rather than ingested.
		if (last === undefined) return;
		if (d === last) return; // policy moved on (e.g. pulled); the block is just stale
		if (hashText(rendered) !== last)
			return this.conflict(file, `rule ${id} edited on disk and in policy`);
		const rule = this.rules.get(id);
		if (rule === undefined) return;
		if (VAR.test(rule.body))
			return this.conflict(file, `rule ${id} uses variables; edit its fragment`);
		if (disk.trim() === "") return this.remove(file, id, last, true);
		if (this.act(file, id, `edit:${d}`))
			this.put({ ...rule, body: disk.trim() }, this.result.updated);
	}

	/** A block rendered last time that is gone from the file. */
	remove(file: string, id: string, last: string, hasBlocks: boolean): undefined {
		if (!hasBlocks)
			return this.conflict(
				file,
				"file lost all its managed blocks; not treating that as deletions (reset policy-ledger.json to re-render)",
			);
		if (!this.act(file, id, "delete")) return;
		this.rules.delete(id);
		this.deleted.add(id);
		this.result.tombstoned.push(id);
		const item = { id, contentHash: last };
		if (!isTombstoned({ ...item, via: "marker" }, this.policy.tombstones)) {
			this.tombstones.push(tombstone(item, this.ctx.host, this.now));
		}
	}

	private ack(c: Candidate): undefined {
		for (const p of c.paragraphs) this.absorbed.paragraphs.add(key(p));
		if (c.blockId !== undefined) this.absorbed.blockIds.add(c.blockId);
	}

	/** Foreign text: skip if tombstoned, update/extend an ingested fragment, else add one. */
	candidate(file: string, harness: HarnessId, c: Candidate): undefined {
		const dead = [...this.policy.tombstones, ...this.tombstones];
		if (isTombstoned({ id: c.id, contentHash: c.hash, via: "hash" }, dead)) {
			return this.ack(c);
		}
		if (this.deleted.has(c.id))
			return this.conflict(file, `block ${c.id} reuses a rule deleted in this run`);
		const rule = this.rules.get(c.id);
		if (rule !== undefined) return this.existing(file, harness, c, rule);
		const paras = c.body
			.split(PARA_SPLIT)
			.filter((p) => p.trim() !== "" && !isHeadingOnly(p.trim()));
		if (c.body.trim() === "" || paras.every((p) => this.known.has(key(p)))) return this.ack(c);
		if (!this.act(file, c.id, `edit:${c.hash}`)) return;
		const source = `ingest:${harness}:${this.ctx.host}`;
		const provenance = { source, machine: this.ctx.host, addedAt: this.now.toISOString() };
		const frontmatter = { id: c.id, harnesses: [harness], provenance };
		this.put({ frontmatter, body: c.body.trim() }, this.result.added);
		this.ack(c);
	}

	private existing(file: string, harness: HarnessId, c: Candidate, rule: Rule): undefined {
		const { harnesses, provenance } = rule.frontmatter;
		if (!provenance.source.startsWith("ingest:")) {
			return this.conflict(file, `block ${c.id} collides with an existing rule`);
		}
		let next = rule;
		if (hashText(rule.body) !== c.hash) {
			if (!this.act(file, c.id, `edit:${c.hash}`)) return;
			next = { ...next, body: c.body.trim() };
		}
		if (!harnesses.includes("all") && !harnesses.includes(harness)) {
			next = { ...next, frontmatter: { ...next.frontmatter, harnesses: [...harnesses, harness] } };
		}
		if (next !== rule) this.put(next, this.result.updated);
		this.ack(c);
	}
}

function candidatesOf(text: string, paras: string[]): Candidate[] | null {
	const groups = units(text, paras);
	if (groups === null) return null;
	return groups.map((g) => {
		const { id, contentHash } = identify(g);
		return { id, hash: contentHash, body: blockBody(g), paragraphs: g.split(PARA_SPLIT) };
	});
}

/** Plans how foreign, edited and deleted rule text in the rendered files folds into the policy. */
export async function planIngest(
	policy: Policy,
	rendered: readonly RenderedFile[],
	ctx: IngestContext,
): Promise<IngestPlan> {
	const p = new Planner(policy, rendered, ctx);
	for (const r of rendered) {
		const file = path.join(ctx.dirs[r.harness], r.relPath);
		const current = await readIfExists(file);
		if (current === null) continue;
		const scan = scanMarkdown(current, r.relPath);
		const owned = new Map(
			scanMarkdown(r.content, "rendered rules").blocks.map((b) => [b.id, b.body]),
		);
		for (const b of scan.blocks) {
			const want = owned.get(b.id);
			if (want !== undefined) p.ownedBlock(file, b.id, b.body, want);
			else {
				p.candidate(file, r.harness, {
					id: b.id,
					hash: hashText(b.body),
					body: b.body,
					paragraphs: [],
					blockId: b.id,
				});
			}
		}
		for (const [id, last] of Object.entries(ctx.ledger[file] ?? {})) {
			if (owned.has(id) && !scan.blocks.some((b) => b.id === id)) {
				p.remove(file, id, last, scan.blocks.length > 0);
			}
		}
		const found = candidatesOf(current.replaceAll("\r\n", "\n"), scan.outside);
		if (found === null)
			p.conflict(file, "foreign text cannot be isolated (marker or fence adjacency)");
		for (const c of found ?? []) p.candidate(file, r.harness, c);
	}
	for (const id of p.deleted) p.absorbed.blockIds.add(id);
	const touched = p.changedIds.size + p.deleted.size > 0;
	if (touched && p.conflicts.length === 0) assertRenders(p, rendered);
	return {
		...p.result,
		changed: [...p.changedIds].flatMap((id) => p.rules.get(id) ?? []),
		deleted: [...p.deleted],
		tombstones: p.tombstones,
		conflicts: p.conflicts,
		absorbed: p.absorbed,
	};
}

/** The new policy must still render everywhere (duplicate paragraphs, `{{vars}}`, markers). */
function assertRenders(p: Planner, rendered: readonly RenderedFile[]): void {
	const next: Policy = { ...p.policy, rules: [...p.rules.values()] };
	for (const r of rendered) {
		try {
			renderRules(next, r.harness, p.ctx.machine, { home: p.ctx.home, os: p.ctx.os });
		} catch (error) {
			if (!(error instanceof RenderError)) throw error;
			p.conflict("policy/rules", error.message);
			return;
		}
	}
}
