import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getStateDir } from "../../platform/paths.js";
import { mergeJson, verifyJson } from "./merge-json.js";
import { mergeMarkdown, verifyMarkdown } from "./merge-markdown.js";
import { mergeToml, verifyToml } from "./merge-toml.js";
import type { HarnessId, MachineFile, Unsupported } from "./schema.js";
import { isPlainObject, type PlainObject, WriteError } from "./write-errors.js";

export { WriteError } from "./write-errors.js";

/** `text` = the whole file is owned (generated Codex rules, Pi/OpenCode `.ts` files). */
export type Format = "json" | "toml" | "markdown" | "text";

/** One file a harness renderer wants written; see `writeOwned` for field meaning. */
export interface HarnessRender {
	files: {
		path: string;
		format: Format;
		owned: string[];
		next: unknown;
		/** Custom merge to pass to `writeOwned` (e.g. Claude hooks). */
		merge?: (current: string | null, next: unknown) => string;
	}[];
	unsupported: Unsupported[];
}

/** Context every renderer receives; renderers ignore the fields they do not need. */
export interface RenderCtx {
	machine: MachineFile | null;
	home: string;
	os: NodeJS.Platform;
	/** MCP ingest is held: renderers keep local servers that the policy does not list. */
	keepLocalMcp?: boolean;
}

export interface WriteOwnedOptions {
	file: string;
	format: Format;
	/**
	 * json/toml: top-level key names the generator owns. markdown: ids of
	 * `ai-sync:rule` marker blocks. text: ignored (the whole file is owned).
	 */
	owned: string[];
	/** json/toml: object holding the owned keys. markdown/text: the generated string. */
	next: unknown;
	/** Directory for the previous-content backup; must be outside every harness-scanned dir. */
	backupRoot: string;
	/** Custom merge (e.g. Claude hooks); replaces the default owned-key merge but is still validated. */
	merge?: (current: string | null, next: unknown) => string;
}

export interface WriteOwnedResult {
	changed: boolean;
	backupPath?: string;
}

const MAX_LINK_HOPS = 40;
const DEFAULT_MODE = 0o644;

function isErrno(err: unknown, code: string): boolean {
	return (err as NodeJS.ErrnoException | undefined)?.code === code;
}

/** Follows symlinks (including dangling ones) to the path that should receive the write. */
async function resolveTarget(file: string): Promise<string> {
	let p = path.resolve(file);
	for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
		try {
			if (!(await fs.lstat(p)).isSymbolicLink()) return p;
			p = path.resolve(path.dirname(p), await fs.readlink(p));
		} catch (err) {
			if (isErrno(err, "ENOENT")) return p;
			throw err;
		}
	}
	throw new WriteError(`too many symlink hops resolving ${file}`);
}

/** realpath of the deepest existing ancestor plus the not-yet-existing remainder. */
async function realish(p: string): Promise<string> {
	const rest: string[] = [];
	let cur = path.resolve(p);
	for (;;) {
		try {
			return path.join(await fs.realpath(cur), ...rest);
		} catch (err) {
			if (!isErrno(err, "ENOENT")) throw err;
			rest.unshift(path.basename(cur));
			const parent = path.dirname(cur);
			if (parent === cur) return path.resolve(p);
			cur = parent;
		}
	}
}

const isInside = (child: string, parent: string): boolean => {
	const rel = path.relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** Backups hold secret-bearing copies, so they must live under the machine-local state dir. */
async function assertBackupRootSafe(backupRoot: string): Promise<void> {
	const allowed = await realish(path.join(getStateDir(), "backups", "policy"));
	if (!isInside(await realish(backupRoot), allowed)) {
		throw new WriteError(`backupRoot ${backupRoot} must be inside ${allowed}`);
	}
}

async function readIfExists(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf-8");
	} catch (err) {
		if (isErrno(err, "ENOENT")) return null;
		throw err;
	}
}

/** Writes the exact bytes that were merged (`content`) to a uniquely named private file. */
async function backup(target: string, backupRoot: string, content: string): Promise<string> {
	await fs.mkdir(backupRoot, { recursive: true, mode: 0o700 });
	await fs.chmod(backupRoot, 0o700);
	const base = path.basename(target);
	const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
	for (let n = 0; n < 5; n++) {
		const dest = path.join(backupRoot, `${base}.${stamp}.${randomBytes(4).toString("hex")}`);
		try {
			await fs.writeFile(dest, content, { encoding: "utf-8", flag: "wx", mode: 0o600 });
			return dest;
		} catch (err) {
			if (!isErrno(err, "EEXIST")) throw err;
		}
	}
	throw new WriteError(`could not create a unique backup name for ${base}`);
}

/** Writes `content` to a fsynced temp file next to `target`; returns its path. */
async function stageTemp(target: string, content: string): Promise<string> {
	const dir = path.dirname(target);
	await fs.mkdir(dir, { recursive: true });
	let mode = DEFAULT_MODE;
	try {
		mode = (await fs.stat(target)).mode & 0o7777;
	} catch (err) {
		if (!isErrno(err, "ENOENT")) throw err;
	}
	const tmp = path.join(dir, `.${path.basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		const handle = await fs.open(tmp, "wx", mode);
		try {
			await handle.writeFile(content, "utf-8");
			await handle.chmod(mode);
			await handle.sync();
		} finally {
			await handle.close();
		}
		if ((await fs.readFile(tmp, "utf-8")) !== content)
			throw new WriteError("temp file verification failed");
		return tmp;
	} catch (err) {
		await fs.rm(tmp, { force: true });
		throw err;
	}
}

function requireObject(next: unknown, owned: string[]): PlainObject {
	if (!isPlainObject(next)) throw new WriteError("next must be an object for json/toml");
	for (const key of Object.keys(next)) {
		if (!owned.includes(key)) throw new WriteError(`next key "${key}" is not declared owned`);
	}
	return next;
}

function defaultMerge(opts: WriteOwnedOptions, cur: string | null): string {
	const { format, owned, next } = opts;
	if (format === "text") {
		if (typeof next !== "string") throw new WriteError("next must be a string for text");
		return next;
	}
	if (format === "markdown") {
		if (typeof next !== "string") throw new WriteError("next must be a string for markdown");
		return mergeMarkdown(cur, next, owned);
	}
	const obj = requireObject(next, owned);
	return format === "json" ? mergeJson(cur, obj, owned) : mergeToml(cur, obj, owned);
}

function validate(format: Format, cur: string | null, merged: string, owned: string[]): void {
	if (typeof merged !== "string") throw new WriteError("merge did not return a string");
	if (format === "json") verifyJson(cur, merged, owned);
	else if (format === "toml") verifyToml(cur, merged, owned);
	else if (format === "markdown") verifyMarkdown(cur, merged, owned);
}

/** Test seam: runs after the merge is staged and before the target is re-checked. */
export interface WriteOwnedSeams {
	beforeCommit?: () => Promise<void> | void;
}

type Attempt = { done: WriteOwnedResult } | { stale: string | null };

async function attempt(
	opts: WriteOwnedOptions,
	target: string,
	cur: string | null,
	seams: WriteOwnedSeams,
): Promise<Attempt> {
	const merged = opts.merge ? opts.merge(cur, opts.next) : defaultMerge(opts, cur);
	if (cur === null && merged === "") return { done: { changed: false } };
	validate(opts.format, cur, merged, opts.owned);
	if (merged === cur) return { done: { changed: false } };
	const tmp = await stageTemp(target, merged);
	try {
		await seams.beforeCommit?.();
		const live = await readIfExists(target);
		if (live !== cur) {
			await fs.rm(tmp, { force: true });
			return { stale: live };
		}
		const backupPath = cur === null ? undefined : await backup(target, opts.backupRoot, cur);
		await fs.rename(tmp, target);
		return { done: backupPath === undefined ? { changed: true } : { changed: true, backupPath } };
	} catch (err) {
		await fs.rm(tmp, { force: true });
		throw err;
	}
}

/**
 * Dry run of `writeOwned`: reads the target, runs the same merge and validation, writes nothing.
 * Throws `WriteError` exactly where `writeOwned` would (foreign or unparseable content).
 */
export async function planOwned(opts: Omit<WriteOwnedOptions, "backupRoot">): Promise<{
	changed: boolean;
}> {
	const target = await resolveTarget(opts.file);
	const cur = await readIfExists(target);
	const merged = opts.merge
		? opts.merge(cur, opts.next)
		: defaultMerge({ ...opts, backupRoot: "" }, cur);
	if (cur === null && merged === "") return { changed: false };
	validate(opts.format, cur, merged, opts.owned);
	return { changed: merged !== cur };
}

/**
 * Writes only the generator-owned part of a config file.
 *
 * Non-owned keys/text survive byte-for-byte; unparseable existing files and
 * invalid merged output fail closed with `WriteError` and leave the original
 * untouched. The write is atomic (same-dir temp + rename), writes through
 * symlinks, keeps the file mode, and backs the previous content up under
 * `backupRoot` (which must be inside the state dir's `backups/policy`; use a
 * fresh per-run directory, backups are not pruned). If the file changes
 * between read and rename it is re-merged once, then the write fails.
 */
export async function writeOwned(
	opts: WriteOwnedOptions,
	seams: WriteOwnedSeams = {},
): Promise<WriteOwnedResult> {
	const target = await resolveTarget(opts.file);
	await assertBackupRootSafe(opts.backupRoot);
	let cur = await readIfExists(target);
	for (let tries = 0; tries < 2; tries++) {
		const res = await attempt(opts, target, cur, seams);
		if ("done" in res) return res.done;
		cur = res.stale;
	}
	throw new WriteError(`${opts.file} changed while writing; refusing to overwrite`);
}

export type { HarnessId };
