import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { getEnabledEnvironments } from "../../core/env-config.js";
import { LockBusyError, withSyncLock } from "../../core/lock.js";
import {
	type DiffItem,
	diffExitCode,
	diffPolicy,
	type PolicyDiffReport,
} from "../../core/policy/diff.js";
import {
	type ImportReport,
	importRules,
	type RuleFragment,
	type RuleSource,
} from "../../core/policy/import-rules.js";
import { loadPolicy, PolicyLoadError } from "../../core/policy/load.js";
import { renderRules, rulesTargetFor } from "../../core/policy/render-rules.js";
import { HarnessId } from "../../core/policy/schema.js";
import {
	getClaudeDir,
	getCodexConfigDir,
	getHomeDir,
	getOpenCodeConfigDir,
	getPiConfigDir,
	getSyncRepoDir,
} from "../../platform/paths.js";

const EXIT_LOCK_BUSY = 75;
const EXIT_ERROR = 2;
const HARNESS_ORDER: readonly HarnessId[] = HarnessId.options;

export interface PolicyIo {
	out: (line: string) => void;
	err: (line: string) => void;
	/** Max wait for the sync lock; defaults to the lock module's own default. */
	lockTimeoutMs?: number;
}

const defaultIo: PolicyIo = {
	out: (l) => console.log(l),
	err: (l) => console.error(l),
};

function harnessDir(h: HarnessId): string {
	const dirs: Record<HarnessId, () => string> = {
		claude: getClaudeDir,
		codex: getCodexConfigDir,
		opencode: getOpenCodeConfigDir,
		pi: getPiConfigDir,
	};
	return dirs[h]();
}

/** Existing rule files of every harness, plus the shared ~/.agent-rules files. */
function importSources(): RuleSource[] {
	const sources: RuleSource[] = HARNESS_ORDER.map((harness) => ({
		harness,
		path: path.join(harnessDir(harness), rulesTargetFor(harness)),
	}));
	for (const name of ["AGENTS.md", "CLAUDE.md"]) {
		sources.push({ harness: "agent-rules", path: path.join(getHomeDir(), ".agent-rules", name) });
	}
	return sources;
}

function enabledHarnesses(): HarnessId[] {
	const enabled = new Set(getEnabledEnvironments());
	return HARNESS_ORDER.filter((h) => enabled.has(h));
}

function serializeFragment(f: RuleFragment): string {
	return `---\n${stringifyYaml(f.frontmatter).trimEnd()}\n---\n${f.body.trim()}\n`;
}

/** Maps rule id -> existing file name under policy/rules (names need not equal ids). */
async function existingRuleFiles(rulesDir: string): Promise<Map<string, string>> {
	const byId = new Map<string, string>();
	let names: string[] = [];
	try {
		names = await fs.readdir(rulesDir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	for (const name of names.filter((n) => n.endsWith(".md"))) {
		const text = await fs.readFile(path.join(rulesDir, name), "utf8");
		const meta = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
		const id = meta === undefined ? undefined : (parseYaml(meta) as { id?: unknown } | null)?.id;
		if (typeof id === "string") byId.set(id, name);
	}
	return byId;
}

/** Throws unless `file` resolves strictly inside `<repoDir>/policy`. */
function assertInsidePolicy(repoDir: string, file: string): void {
	const rel = path.relative(path.join(repoDir, "policy"), path.resolve(file));
	if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new Error(`Refusing to write outside policy/: ${file}`);
	}
}

async function writeInsidePolicy(repoDir: string, file: string, content: string): Promise<void> {
	assertInsidePolicy(repoDir, file);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content);
}

export interface PolicyImportOptions {
	repoDir?: string;
	lockTimeoutMs?: number;
}

/**
 * Imports existing harness rule files and ~/.agent-rules into policy/rules/*.md and writes
 * policy/import-report.json. Writes only under `<repo>/policy/`; never commits.
 */
export async function handlePolicyImport(opts: PolicyImportOptions = {}): Promise<ImportReport> {
	const repoDir = opts.repoDir ?? getSyncRepoDir();
	return withSyncLock(
		repoDir,
		async () => {
			const loaded = await loadPolicy(repoDir);
			const existing = loaded.kind === "loaded" ? loaded.policy : null;
			const { fragments, report } = await importRules(importSources(), existing);
			const rulesDir = path.join(repoDir, "policy", "rules");
			const files = await existingRuleFiles(rulesDir);
			const changed = new Set(report.merged);
			for (const f of fragments) {
				const id = f.frontmatter.id;
				if (!changed.has(id)) continue;
				const name = files.get(id) ?? `${id}.md`;
				await writeInsidePolicy(repoDir, path.join(rulesDir, name), serializeFragment(f));
			}
			const reportFile = path.join(repoDir, "policy", "import-report.json");
			await writeInsidePolicy(repoDir, reportFile, `${JSON.stringify(report, null, 2)}\n`);
			return report;
		},
		{ timeoutMs: opts.lockTimeoutMs },
	);
}

export interface PolicyDiffOptions {
	repoDir?: string;
	harness?: HarnessId;
	json?: boolean;
}

/** Renders rules for the enabled harnesses (or just `harness`) and compares them with disk. */
export async function handlePolicyDiff(opts: PolicyDiffOptions = {}): Promise<PolicyDiffReport> {
	const loaded = await loadPolicy(opts.repoDir ?? getSyncRepoDir());
	if (loaded.kind === "absent") return { items: [] };
	const targets = opts.harness ? [opts.harness] : enabledHarnesses();
	const ctx = { home: getHomeDir(), os: process.platform };
	const files = targets.map((h) => renderRules(loaded.policy, h, loaded.machine, ctx));
	return diffPolicy(files, []);
}

function statusColor(status: DiffItem["status"]): string {
	if (status === "in-sync") return pc.green(status);
	if (status === "differs" || status === "missing") return pc.red(status);
	return pc.yellow(status);
}

function formatDiffTable(report: PolicyDiffReport): string[] {
	if (report.items.length === 0) return [pc.green("No policy differences.")];
	return report.items.map((i) => {
		const detail = [i.ids?.length ? `ids: ${i.ids.join(", ")}` : "", i.reason ?? ""]
			.filter(Boolean)
			.join("; ");
		return `${i.harness.padEnd(9)}${i.path.padEnd(12)}${statusColor(i.status)}${detail ? `  ${detail}` : ""}`;
	});
}

function formatImportSummary(report: ImportReport): string[] {
	const n = report.merged.length;
	return [
		pc.green(`Imported ${n} fragment${n === 1 ? "" : "s"} into policy/rules (not committed).`),
		`${report.duplicatesCollapsed.length} duplicate(s) collapsed, ${report.unmapped.length} unmapped.`,
		...report.unmapped.map((u) => pc.yellow(`  unmapped: ${u}`)),
	];
}

/** Sets the exit code for a failure and prints the message on stderr. */
function fail(io: PolicyIo, label: string, error: unknown): void {
	if (error instanceof LockBusyError) {
		io.err(pc.red(`${label}: ${error.message}`));
		process.exitCode = EXIT_LOCK_BUSY;
		return;
	}
	const message =
		error instanceof PolicyLoadError || error instanceof Error ? error.message : String(error);
	io.err(pc.red(`${label} failed: ${message}`));
	process.exitCode = EXIT_ERROR;
}

function parseHarness(value: string | undefined): HarnessId | undefined {
	if (value === undefined) return undefined;
	const parsed = HarnessId.safeParse(value);
	if (!parsed.success) {
		throw new Error(`Unknown harness "${value}" (expected ${HARNESS_ORDER.join(", ")})`);
	}
	return parsed.data;
}

export function registerPolicyCommand(program: Command, io: PolicyIo = defaultIo): void {
	const policy = program.command("policy").description("Cross-harness policy commands");

	policy
		.command("import")
		.description("Build policy/rules from existing harness rule files and ~/.agent-rules")
		.option("--repo <dir>", "Sync repo directory (default: ~/.ai-sync)")
		.action(async (opts: { repo?: string }) => {
			try {
				const report = await handlePolicyImport({
					repoDir: opts.repo,
					lockTimeoutMs: io.lockTimeoutMs,
				});
				for (const line of formatImportSummary(report)) io.out(line);
				process.exitCode = 0;
			} catch (error) {
				fail(io, "Policy import", error);
			}
		});

	policy
		.command("diff")
		.description("Show what differs between disk and the rendered policy (exit 1 on difference)")
		.option("--harness <id>", `Only this harness (${HARNESS_ORDER.join("|")})`)
		.option("--json", "Print machine-readable JSON to stdout", false)
		.option("--repo <dir>", "Sync repo directory (default: ~/.ai-sync)")
		.action(async (opts: { harness?: string; json: boolean; repo?: string }) => {
			try {
				const report = await handlePolicyDiff({
					repoDir: opts.repo,
					harness: parseHarness(opts.harness),
					json: opts.json,
				});
				if (opts.json) io.out(JSON.stringify(report, null, 2));
				else for (const line of formatDiffTable(report)) io.out(line);
				process.exitCode = diffExitCode(report);
			} catch (error) {
				fail(io, "Policy diff", error);
			}
		});
}
