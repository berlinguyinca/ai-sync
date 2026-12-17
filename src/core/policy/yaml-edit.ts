import { type Document, isMap, isSeq, parseDocument } from "yaml";

/** Thrown when a policy YAML file cannot be edited in place (it does not parse). */
export class YamlEditError extends Error {}

function parseEditable(text: string): Document.Parsed {
	const doc = parseDocument(text);
	if (doc.errors.length > 0) {
		throw new YamlEditError(
			`cannot edit YAML in place: ${doc.errors[0]?.message ?? "parse error"}`,
		);
	}
	return doc;
}

/**
 * Flips the `status` of the item whose `id` matches in the top-level `hooks` sequence, editing the
 * YAML document in place so comments and formatting elsewhere survive. Returns null when no item
 * matches (the caller writes nothing).
 */
export function setHookStatus(text: string, id: string, status: "active"): string | null {
	const doc = parseEditable(text);
	const hooks = doc.get("hooks", true);
	if (!isSeq(hooks)) return null;
	const hook = hooks.items.find((item) => isMap(item) && item.get("id") === id);
	if (!isMap(hook)) return null;
	hook.set("status", status);
	return doc.toString();
}

/**
 * Appends `items` to the sequence at top-level `key`, keeping every comment and existing item as
 * written. A null `text` creates the document from `seed` plus the key; a missing or empty key is
 * created. With no items the text is returned unchanged.
 */
export function appendItems(
	text: string | null,
	key: string,
	items: readonly unknown[],
	seed: Record<string, unknown> = {},
): string {
	if (text === null) {
		const doc = parseDocument("");
		doc.contents = doc.createNode({ ...seed, [key]: items }) as typeof doc.contents;
		return doc.toString();
	}
	if (items.length === 0) return text;
	const doc = parseEditable(text);
	const seq = doc.get(key, true);
	if (isSeq(seq)) for (const item of items) seq.add(doc.createNode(item));
	else doc.set(key, items);
	return doc.toString();
}
