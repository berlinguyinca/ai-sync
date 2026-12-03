/** Lower-cases `text` into an id-safe slug: `[a-z0-9._-]`, starting alphanumeric, no trailing `-`. */
export function slugify(text: string): string {
	const safe = text
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "");
	// A `-+$` regex is quadratic on a long inner dash run, so trim the tail by hand.
	let end = safe.length;
	while (end > 0 && safe.charCodeAt(end - 1) === 45) end--;
	return safe.slice(0, end);
}
