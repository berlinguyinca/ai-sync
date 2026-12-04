import { createHash } from "node:crypto";
import { normalizeText } from "./import-rules.js";
import { Tombstone } from "./schema.js";

/**
 * Item identity for ingest (spec §Ingest). A block maps to a stable id so an installer that
 * re-appends it is recognised, and a tombstone suppresses it only while its content is unchanged.
 *
 * Reusing normalizeText from import-rules.ts: whitespace and line-ending noise never changes
 * the hash, real edits always do.
 */

export interface BlockIdentity {
	id: string;
	contentHash: string;
	via: "marker" | "heading" | "hash";
}

// Copied from import-rules.ts (MARKER_OPEN is not exported there).
const RULE_OPEN = /^<!--\s*ai-sync:rule\s+([a-z0-9][a-z0-9._-]*)\s*-->$/;
const RULE_CLOSE = /^<!--\s*\/ai-sync:rule\s*-->$/;
// Intentional: a whitespace-only marker name (`<!-- BEGIN  -->`) no longer matches.
const BEGIN = /^<!--\s*BEGIN\s+(\S(?:.*\S)?)\s*-->$/;
const END = /^<!--\s*END\s+(\S(?:.*\S)?)\s*-->$/;
// A closing `#` run counts only after whitespace, so `## C#` keeps `C#`.
const HEADING = /^ {0,3}(#{1,6})\s+(\S(?:.*?\S)??)(?:\s+#+)?\s*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const MAX_SLUG = 48;
const idSchema = Tombstone.shape.id;

/**
 * Id namespaces: a valid marker id stays bare; heading ids are `<slug>-<hash8>`; unmarked blocks
 * are `block-<32 hex>`. Residual risk: a user can deliberately name a marker in the
 * `<slug>-<hash8>` or `block-<hex>` form and collide with a derived id.
 */
function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

// Local on purpose: import-rules.ts does not export its slug helper (and it truncates without
// a disambiguating suffix, which identity needs).
function slugOf(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/** `slug-<hash8>` so distinct raw text never shares an id. */
function disambiguated(raw: string, fallback: string): string {
	const slug = slugOf(raw).slice(0, MAX_SLUG).replace(/-+$/, "");
	return `${slug === "" ? fallback : slug}-${sha256(raw).slice(0, 8)}`;
}

function markerId(raw: string): string {
	return idSchema.safeParse(raw).success ? raw : disambiguated(raw, "marker");
}

/** Heading level and raw text are hashed, so `# Setup`, `## Setup`, `C#` and `C++` all differ. */
function headingId(level: number, raw: string): string | null {
	const slug = slugOf(raw).slice(0, MAX_SLUG).replace(/-+$/, "");
	if (slug === "") return null;
	return `${slug}-${sha256(`${level}:${raw}`).slice(0, 8)}`;
}

/** CommonMark fenced-code tracking; an unclosed fence swallows the rest of the block. */
export class Fences {
	private open: { char: string; len: number } | null = null;

	get isOpen(): boolean {
		return this.open !== null;
	}

	inFence(line: string): boolean {
		const run = FENCE.exec(line)?.[1];
		if (this.open === null) {
			if (run === undefined) return false;
			this.open = { char: run.charAt(0), len: run.length };
			return true;
		}
		const closes =
			run !== undefined &&
			run.charAt(0) === this.open.char &&
			run.length >= this.open.len &&
			line.trim() === run;
		if (closes) this.open = null;
		return true;
	}
}

interface Opener {
	raw: string;
	isClose: (trimmed: string) => boolean;
}

function openerOf(t: string): Opener | null {
	const rule = RULE_OPEN.exec(t)?.[1];
	if (rule !== undefined) return { raw: rule, isClose: (x) => RULE_CLOSE.test(x) };
	const begin = BEGIN.exec(t)?.[1];
	if (begin !== undefined) return { raw: begin, isClose: (x) => END.exec(x)?.[1] === begin };
	return null;
}

interface Scan {
	marker: string | null;
	/** Block text with the first opener and its paired closer removed. */
	body: string;
}

function scan(block: string): Scan {
	const fences = new Fences();
	const kept: string[] = [];
	let opener: Opener | null = null;
	for (const line of block.replace(/\r\n?/g, "\n").split("\n")) {
		const t = line.trim();
		if (fences.inFence(line)) {
			kept.push(line);
		} else if (opener === null && openerOf(t) !== null) {
			opener = openerOf(t);
		} else if (opener === null || !opener.isClose(t)) {
			kept.push(line);
		}
	}
	return { marker: opener?.raw ?? null, body: kept.join("\n") };
}

/** sha256 of the normalized text: the `contentHash` of a block with this body. */
export function hashText(text: string): string {
	return sha256(normalizeText(text));
}

/** The block text with its first opener and paired closer removed (the fragment body). */
export function blockBody(block: string): string {
	return scan(block).body;
}

/**
 * Identity order: explicit marker, then heading slug, then normalized-content hash. The marker
 * and heading ids are stable across edits; the hash id changes with content (an edited
 * unmarked block is a new item). `contentHash` is always the sha256 of the normalized body.
 */
export function identify(block: string): BlockIdentity {
	const { marker, body } = scan(block);
	// Reuses normalizeText so ingest and import agree on equality. Known trade-off: edits that
	// differ only in trailing whitespace (e.g. Markdown hard breaks) hash equal.
	const contentHash = sha256(normalizeText(body));
	if (marker !== null) return { id: markerId(marker), contentHash, via: "marker" };
	const first = body.split("\n").find((l) => l.trim() !== "") ?? "";
	const m = HEADING.exec(first);
	const hid =
		m?.[1] === undefined || m[2] === undefined ? null : headingId(m[1].length, m[2].trim());
	if (hid !== null) return { id: hid, contentHash, via: "heading" };
	return { id: `block-${contentHash.slice(0, 32)}`, contentHash, via: "hash" };
}

/** True only when a tombstone matches both id and content hash; an edited block is new. */
export function isTombstoned(b: BlockIdentity, tombstones: readonly Tombstone[]): boolean {
	return tombstones.some((t) => t.id === b.id && t.contentHash === b.contentHash);
}

export function tombstone(
	item: { id: string; contentHash: string },
	machine: string,
	now: Date = new Date(),
): Tombstone {
	return Tombstone.parse({
		id: item.id,
		contentHash: item.contentHash,
		deletedAt: now.toISOString(),
		machine,
	});
}
