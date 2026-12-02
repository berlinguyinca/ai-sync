import { createHash } from "node:crypto";
import { FenceTracker, normalizeText } from "./import-rules.js";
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

const OPEN_MARKERS = [
	/^<!--\s*BEGIN\s+(.+?)\s*-->$/,
	/^<!--\s*ai-sync:rule\s+(\S+)\s*-->$/,
] as const;
const CLOSE_MARKERS = [/^<!--\s*END\b.*-->$/, /^<!--\s*\/ai-sync:rule\s*-->$/] as const;
const HEADING = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/;
const MAX_SLUG = 48;
const idSchema = Tombstone.shape.id;

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function slugOf(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/** `slug-<hash8>` so distinct raw text never shares an id; plain `slug` is never used here. */
function disambiguated(raw: string, fallback: string): string {
	const slug = slugOf(raw).slice(0, MAX_SLUG).replace(/-+$/, "");
	return `${slug === "" ? fallback : slug}-${sha256(raw).slice(0, 8)}`;
}

function markerId(raw: string): string {
	return idSchema.safeParse(raw).success ? raw : disambiguated(raw, "marker");
}

function headingId(raw: string): string | null {
	const slug = slugOf(raw);
	if (slug === "") return null;
	return slug.length <= MAX_SLUG ? slug : disambiguated(raw, "heading");
}

interface Scan {
	/** Raw id from the first opening marker outside a code fence. */
	marker: string | null;
	/** Block text with marker lines removed. */
	body: string;
}

function scan(block: string): Scan {
	const fence = new FenceTracker();
	const kept: string[] = [];
	let marker: string | null = null;
	for (const line of block.replace(/\r\n?/g, "\n").split("\n")) {
		if (fence.inFence(line)) {
			kept.push(line);
			continue;
		}
		const t = line.trim();
		const open = OPEN_MARKERS.map((re) => re.exec(t)?.[1]).find((m) => m !== undefined);
		if (open !== undefined) {
			marker ??= open;
		} else if (!CLOSE_MARKERS.some((re) => re.test(t))) {
			kept.push(line);
		}
	}
	return { marker, body: kept.join("\n") };
}

/**
 * Identity order: explicit marker, then heading slug, then normalized-content hash. The marker
 * and heading ids are stable across edits; the hash id changes with content (an edited
 * unmarked block is a new item). `contentHash` is always the sha256 of the normalized body.
 */
export function identify(block: string): BlockIdentity {
	const { marker, body } = scan(block);
	const contentHash = sha256(normalizeText(body));
	if (marker !== null) return { id: markerId(marker), contentHash, via: "marker" };
	const first = body.split("\n").find((l) => l.trim() !== "") ?? "";
	const heading = HEADING.exec(first)?.[1];
	const hid = heading === undefined ? null : headingId(heading);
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
	return { id: item.id, contentHash: item.contentHash, deletedAt: now.toISOString(), machine };
}
