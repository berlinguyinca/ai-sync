import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { ensureStateDir } from "../../platform/paths.js";
import { MAX_SCAN_BYTES, scanForSecrets } from "../secret-scan.js";

const execFileAsync = promisify(execFile);
const CHUNK = 500;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

/** One secret found somewhere in history. Never carries the value. */
export interface HistoryFinding {
	/** Earliest commit (by commit time; log order breaks ties) that touched the blob. */
	commit: string;
	path: string;
	line: number;
	ruleId: string;
}

export interface HistoryScanResult {
	findings: HistoryFinding[];
	/** Unique blobs enumerated. */
	blobs: number;
	/** Blobs not scanned (binary, oversized or scanner error). */
	skipped: number;
}

async function git(repoDir: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd: repoDir,
		maxBuffer: GIT_MAX_BUFFER,
		encoding: "utf8",
	});
	return stdout;
}

function pipeToGit(repoDir: string, args: string[], input: string): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, { cwd: repoDir, stdio: ["pipe", "pipe", "ignore"] });
		const out: Buffer[] = [];
		child.stdout.on("data", (b: Buffer) => out.push(b));
		child.on("error", reject);
		child.on("close", (code) =>
			code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`git ${args[0]} exited ${code}`)),
		);
		child.stdin.on("error", () => undefined);
		child.stdin.end(input);
	});
}

/** Unique blob oids from `rev-list --objects --all`, each with the first path seen. */
async function enumerateBlobs(repoDir: string): Promise<Map<string, string>> {
	const listing = await git(repoDir, ["rev-list", "--objects", "--all"]);
	const candidates = new Map<string, string>();
	for (const line of listing.split("\n")) {
		const space = line.indexOf(" ");
		if (space < 0) continue; // commits (and the root tree) carry no path
		const oid = line.slice(0, space);
		if (!candidates.has(oid)) candidates.set(oid, line.slice(space + 1));
	}
	const blobs = new Map<string, string>();
	const oids = [...candidates.keys()];
	for (let i = 0; i < oids.length; i += CHUNK) {
		const chunk = oids.slice(i, i + CHUNK);
		const out = await pipeToGit(
			repoDir,
			["cat-file", "--batch-check=%(objectname) %(objecttype)"],
			`${chunk.join("\n")}\n`,
		);
		for (const row of out.toString("utf8").split("\n")) {
			const [oid, type] = row.split(" ");
			const p = oid ? candidates.get(oid) : undefined;
			if (oid && type === "blob" && p !== undefined) blobs.set(oid, p);
		}
	}
	return blobs;
}

/** Reads blob contents via `cat-file --batch`; oversized blobs come back as null. */
async function readBlobs(repoDir: string, oids: string[]): Promise<Map<string, string | null>> {
	const out = await pipeToGit(repoDir, ["cat-file", "--batch"], `${oids.join("\n")}\n`);
	const result = new Map<string, string | null>();
	let pos = 0;
	while (pos < out.length) {
		const eol = out.indexOf(0x0a, pos);
		if (eol < 0) break;
		const [oid, , sizeText] = out.subarray(pos, eol).toString("utf8").split(" ");
		const size = Number(sizeText);
		pos = eol + 1;
		if (!oid || !Number.isFinite(size)) continue;
		result.set(oid, size > MAX_SCAN_BYTES ? null : out.subarray(pos, pos + size).toString("utf8"));
		pos += size + 1;
	}
	return result;
}

async function earliestCommit(repoDir: string, oid: string): Promise<string> {
	const log = await git(repoDir, ["log", "--all", `--find-object=${oid}`, "--format=%ct %H"]);
	let best: { time: number; hash: string } | undefined;
	for (const row of log.split("\n")) {
		const [t, hash] = row.split(" ");
		const time = Number(t);
		if (hash && Number.isFinite(time) && (!best || time <= best.time)) best = { time, hash };
	}
	return best?.hash ?? "unknown";
}

/**
 * Scans every unique blob reachable from any ref with the secret scanner.
 * Read-only: runs rev-list, cat-file and log only.
 */
export async function scanHistory(repoDir: string): Promise<HistoryScanResult> {
	const blobs = await enumerateBlobs(repoDir);
	const oids = [...blobs.keys()];
	const findings: HistoryFinding[] = [];
	let skipped = 0;
	for (let i = 0; i < oids.length; i += CHUNK) {
		const contents = await readBlobs(repoDir, oids.slice(i, i + CHUNK));
		for (const [oid, content] of contents) {
			const blobPath = blobs.get(oid) ?? "";
			if (content === null) {
				skipped++;
				continue;
			}
			const scan = await scanForSecrets([{ path: blobPath, content }]);
			skipped += scan.skipped.length;
			if (scan.findings.length === 0) continue;
			const commit = await earliestCommit(repoDir, oid);
			for (const f of scan.findings) {
				findings.push({ commit, path: blobPath, line: f.line, ruleId: f.ruleId });
			}
		}
	}
	findings.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
	return { findings, blobs: oids.length, skipped };
}

/**
 * Writes the report (mode 600) under getStateDir()/reports. Refuses a location
 * inside the sync repo, since the report would then be committed and pushed.
 */
export function writeHistoryReport(result: HistoryScanResult, repoDir: string): string {
	const dir = ensureStateDir("reports");
	const rel = path.relative(fs.realpathSync(repoDir), fs.realpathSync(dir));
	if (rel === "" || !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))) {
		throw new Error(`Refusing to write the report inside the sync repo: ${dir}`);
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const file = path.join(dir, `secret-history-${stamp}.json`);
	const body = { generatedAt: new Date().toISOString(), ...result };
	fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
	fs.chmodSync(file, 0o600);
	return file;
}
