import { trimEndChars } from "../strings/trim-end.js";

/** Lower-cases `text` into an id-safe slug: `[a-z0-9._-]`, starting alphanumeric, no trailing `-`. */
export function slugify(text: string): string {
	const safe = text
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "");
	return trimEndChars(safe, "-");
}
