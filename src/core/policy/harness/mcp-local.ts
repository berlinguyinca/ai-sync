import * as fs from "node:fs";
import { parse as parseToml } from "smol-toml";
import type { Policy } from "../schema.js";
import type { RenderCtx } from "../write.js";
import { WriteError } from "../write-errors.js";

type Json = Record<string, unknown>;

function readTable(file: string, key: string, format: "json" | "toml"): Json {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new WriteError(`cannot read ${file} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
	}
	let doc: Json;
	try {
		doc = (format === "json" ? JSON.parse(text) : parseToml(text)) as Json;
	} catch {
		// Never read an unparseable config as "no local servers": the write would drop them.
		throw new WriteError(`cannot parse ${file} to keep its local MCP servers`);
	}
	const table = doc[key];
	return table !== null && typeof table === "object" && !Array.isArray(table)
		? (table as Json)
		: {};
}

/**
 * While MCP ingest is held (inline secret, conflict or unmapped entry), the renderers must not
 * drop servers that exist only locally: their entries are kept verbatim, policy ids win.
 */
export function keepLocalServers(
	p: Policy,
	ctx: RenderCtx | undefined,
	file: string,
	key: string,
	format: "json" | "toml",
	rendered: Json,
): Json {
	if (!ctx?.keepLocalMcp) return rendered;
	const ids = new Set(p.mcp.map((s) => s.id));
	const local = Object.entries(readTable(file, key, format)).filter(([id]) => !ids.has(id));
	return { ...Object.fromEntries(local), ...rendered };
}
