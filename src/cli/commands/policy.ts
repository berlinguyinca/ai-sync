import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Command, Option } from "commander";
import pc from "picocolors";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { getEnabledEnvironments, getInstalledPolicyHarnesses } from "../../core/env-config.js";
import { LockBusyError, withSyncLock } from "../../core/lock.js";
import { type ApplyOutcome, applyPolicy } from "../../core/policy/apply.js";
import {
	type DiffItem,
	defaultHarnessDirs,
	diffExitCode,
	diffPolicy,
	dirExists,
	type PolicyDiffReport,
} from "../../core/policy/diff.js";
import { floorEnforcement, renderHarness } from "../../core/policy/harness/index.js";
import { importPermissions, type PermissionImport } from "../../core/policy/import-permissions.js";
import {
	type ImportReport,
	importRules,
	type RuleFragment,
	type RuleSource,
} from "../../core/policy/import-rules.js";
import {
	type IngestPlan,
	ledgerEntry,
	planIngest,
	readLedger,
	writeLedger,
} from "../../core/policy/ingest.js";
import {
	hasStructured,
	keepsLocalMcp,
	planMcp,
	planStructuredIngest,
	type StructuredPlan,
	structuredReport,
} from "../../core/policy/ingest-structured.js";
import { loadPolicy, PolicyLoadError } from "../../core/policy/load.js";
import { importMcp } from "../../core/policy/mcp.js";
import { renderRules, rulesTargetFor } from "../../core/policy/render-rules.js";
import { shouldReport } from "../../core/policy/reported-state.js";
import { HarnessId, type Policy, type Unsupported } from "../../core/policy/schema.js";
import {
	applySkillExposure,
	diffSkillExposure,
	skillPlanFor,
} from "../../core/policy/skills-apply.js";
import { appendItems, setHookStatus } from "../../core/policy/yaml-edit.js";
import {
	type MigrateResult,
	migrateInlineSecrets,
	toSecretName,
} from "../../core/secrets/migrate-inline.js";
import {
	getClaudeDir,
	getCodexConfigDir,
	getHomeDir,
	getOpenCodeConfigDir,
	getPiConfigDir,
	getStateDir,
	getSyncRepoDir,
} from "../../platform/paths.js";
import { reportLockBusy } from "../lock-busy.js";

const EXIT_LOCK_BUSY = 75;
const EXIT_ERROR = 1;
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

/** Synced or merely installed: rendering policy only writes local files. */
function enabledHarnesses(): HarnessId[] {
	const enabled = new Set([...getEnabledEnvironments(), ...getInstalledPolicyHarnesses()]);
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

function isInside(parent: string, child: string): boolean {
	const rel = path.relative(parent, child);
	return rel === ".." || rel.startsWith(`..${path.sep}`) ? false : !path.isAbsolute(rel);
}

async function lstatOrNull(p: string): Promise<import("node:fs").Stats | null> {
	try {
		return await fs.lstat(p);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

/** Refuses symlinked policy/ or policy/rules/ before anything is read or written. */
async function assertNoSymlinkedPolicyDirs(repoDir: string): Promise<void> {
	for (const dir of [path.join(repoDir, "policy"), path.join(repoDir, "policy", "rules")]) {
		if ((await lstatOrNull(dir))?.isSymbolicLink()) {
			throw new Error(`Refusing to import: ${dir} is a symlink`);
		}
	}
}

/**
 * Writes `file` only if it resolves strictly inside `<repoDir>/policy` both lexically and
 * by realpath, and the file itself is not a symlink.
 */
async function writeInsidePolicy(repoDir: string, file: string, content: string): Promise<void> {
	const policyDir = path.resolve(repoDir, "policy");
	const target = path.resolve(file);
	if (target === policyDir || !isInside(policyDir, target)) {
		throw new Error(`Refusing to write outside policy/: ${file}`);
	}
	await fs.mkdir(path.dirname(target), { recursive: true });
	const realPolicy = await fs.realpath(policyDir);
	const realDir = await fs.realpath(path.dirname(target));
	if (!isInside(realPolicy, path.join(realDir, path.basename(target)))) {
		throw new Error(`Refusing to write outside policy/ (symlink): ${file}`);
	}
	if ((await lstatOrNull(target))?.isSymbolicLink()) {
		throw new Error(`Refusing to overwrite symlink: ${file}`);
	}
	const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
	try {
		await fs.writeFile(tmp, content, { flag: "wx" });
		await fs.rename(tmp, target);
	} catch (err) {
		await fs.rm(tmp, { force: true });
		throw err;
	}
}

/** Picks `<id>.md`, else `<id>-2.md`, ... skipping every name already present in the rules dir. */
function freeRuleName(id: string, taken: ReadonlySet<string>): string {
	for (let n = 1; ; n++) {
		const name = n === 1 ? `${id}.md` : `${id}-${n}.md`;
		if (!taken.has(name)) return name;
	}
}

async function ruleFileNames(rulesDir: string): Promise<Set<string>> {
	try {
		return new Set(await fs.readdir(rulesDir));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		return new Set();
	}
}

/** Adds the imported allow entries to `policy/permissions.yaml`, keeping its deny floor. */
async function importPermissionsInto(
	repoDir: string,
	existing: Policy | null,
): Promise<PermissionImport["report"]> {
	const imported = await importPermissions(getHomeDir());
	const prior = existing?.permissions;
	const allow = [...new Set([...(prior?.allow ?? []), ...imported.allow])];
	const doc = { posture: "no-prompts", allow, denyFloor: prior?.denyFloor ?? [] };
	const file = path.join(repoDir, "policy", "permissions.yaml");
	await writeInsidePolicy(repoDir, file, stringifyYaml(doc));
	return imported.report;
}

export type PolicyImportResult = ImportReport & {
	permissions: PermissionImport["report"];
	secrets: MigrateResult;
	/** Set when secrets were moved: directory holding the plaintext pre-rewrite file copies. */
	secretBackupDir?: string;
};

const hasSecretItems = (r: MigrateResult): boolean =>
	r.moved.length + r.failed.length + r.skipped.length > 0;

const MOVE_HINT = "run `ai-sync policy import --move-secrets` to move it";

/**
 * Inline MCP secrets: by default only REPORTED by name. With `move`, they go into the encrypted
 * store and the local file keeps a reference. The report carries names and reasons only.
 */
async function handleInlineSecrets(
	repoDir: string,
	move: boolean,
): Promise<{ secrets: MigrateResult; backupDir?: string }> {
	const home = getHomeDir();
	const { inlineSecrets } = await importMcp(home);
	if (inlineSecrets.length === 0) return { secrets: { moved: [], failed: [], skipped: [] } };
	if (!move) {
		const names = new Set(inlineSecrets.map((s) => toSecretName(s.server, s.key)));
		const skipped = [...names].map((name) => ({
			name,
			reason: `inline secret found; ${MOVE_HINT}`,
		}));
		return { secrets: { moved: [], failed: [], skipped } };
	}
	const stateDir = getStateDir();
	const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
	const backupDir = path.join(stateDir, "backups", "policy", `${stamp}-${process.pid}`);
	const secrets = await migrateInlineSecrets(inlineSecrets, {
		home,
		ctx: { repoDir, home, stateDir },
		backupRoot: backupDir,
	});
	return { secrets, ...(secrets.moved.length > 0 ? { backupDir } : {}) };
}

export interface PolicyImportOptions {
	repoDir?: string;
	/** Move inline MCP secrets into the encrypted store (default: only report them). */
	moveSecrets?: boolean;
	lockTimeoutMs?: number;
}

/**
 * Imports existing harness rule files and ~/.agent-rules into policy/rules/*.md and writes
 * policy/import-report.json. Writes only under `<repo>/policy/`; never commits.
 */
export async function handlePolicyImport(
	opts: PolicyImportOptions = {},
): Promise<PolicyImportResult> {
	const repoDir = opts.repoDir ?? getSyncRepoDir();
	return withSyncLock(
		repoDir,
		async () => {
			await assertNoSymlinkedPolicyDirs(repoDir);
			const loaded = await loadPolicy(repoDir);
			const existing = loaded.kind === "loaded" ? loaded.policy : null;
			const { fragments, report } = await importRules(importSources(), existing);
			const rulesDir = path.join(repoDir, "policy", "rules");
			const files = await existingRuleFiles(rulesDir);
			const taken = await ruleFileNames(rulesDir);
			const changed = new Set(report.merged);
			for (const f of fragments) {
				const id = f.frontmatter.id;
				if (!changed.has(id)) continue;
				const name = files.get(id) ?? freeRuleName(id, taken);
				taken.add(name);
				await writeInsidePolicy(repoDir, path.join(rulesDir, name), serializeFragment(f));
			}
			const { secrets, backupDir } = await handleInlineSecrets(repoDir, opts.moveSecrets === true);
			const reportFile = path.join(repoDir, "policy", "import-report.json");
			const saved = hasSecretItems(secrets) ? { ...report, secrets } : report;
			await writeInsidePolicy(repoDir, reportFile, `${JSON.stringify(saved, null, 2)}\n`);
			const permissions = await importPermissionsInto(repoDir, existing);
			return {
				...report,
				permissions,
				secrets,
				...(backupDir ? { secretBackupDir: backupDir } : {}),
			};
		},
		{ timeoutMs: opts.lockTimeoutMs },
	);
}

export interface PolicyDiffOptions {
	repoDir?: string;
	harness?: HarnessId;
}

/** Renders rules for the enabled harnesses (or just `harness`) and compares them with disk. */
export async function handlePolicyDiff(opts: PolicyDiffOptions = {}): Promise<PolicyDiffReport> {
	const loaded = await loadPolicy(opts.repoDir ?? getSyncRepoDir());
	if (loaded.kind === "absent") return { items: [] };
	const targets = opts.harness ? [opts.harness] : enabledHarnesses();
	const ctx = { home: getHomeDir(), os: process.platform };
	const files = targets.map((h) => renderRules(loaded.policy, h, loaded.machine, ctx));
	const dirs = defaultHarnessDirs();
	const host = loaded.machine?.hostname ?? os.hostname();
	const renderCtx = {
		machine: loaded.machine,
		...ctx,
		keepLocalMcp: keepsLocalMcp(
			await planMcp(loaded.policy, ctx.home, host, { harness: opts.harness }),
		),
	};
	const unsupported: Unsupported[] = [];
	const floor: DiffItem[] = [];
	for (const h of targets) {
		const render = renderHarness(h, loaded.policy, renderCtx);
		unsupported.push(...render.unsupported);
		floor.push(
			(await dirExists(dirs[h]))
				? await floorEnforcement(h, render)
				: {
						harness: h,
						path: "floor-enforced",
						status: "skipped",
						reason: "harness config dir not found",
					},
		);
	}
	const report = await diffPolicy(files, unsupported, dirs);
	const skills = await diffSkillExposure(skillPlanFor(loaded.policy, ctx.home, targets), ctx.home);
	return { items: [...report.items, ...floor, ...skills] };
}

export type PolicyApplyOptions = PolicyDiffOptions & { lockTimeoutMs?: number };

const hasIngest = (p: IngestPlan): boolean => p.changed.length + p.deleted.length > 0;

async function readTextOrNull(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

/** Writes ingested fragments and tombstones into policy/, backing up what they replace. */
async function persistIngest(repoDir: string, plan: IngestPlan, backupRoot: string): Promise<void> {
	const rulesDir = path.join(repoDir, "policy", "rules");
	const files = await existingRuleFiles(rulesDir);
	const taken = await ruleFileNames(rulesDir);
	const backup = async (name: string): Promise<void> => {
		await fs.mkdir(path.join(backupRoot, "rules"), { recursive: true });
		await fs.copyFile(path.join(rulesDir, name), path.join(backupRoot, "rules", name));
	};
	for (const rule of plan.changed) {
		const id = rule.frontmatter.id;
		const existing = files.get(id);
		if (existing !== undefined) await backup(existing);
		const name = existing ?? freeRuleName(`80-ingested-${id}`, taken);
		taken.add(name);
		await writeInsidePolicy(repoDir, path.join(rulesDir, name), serializeFragment(rule));
	}
	if (plan.tombstones.length > 0) {
		const file = path.join(repoDir, "policy", "tombstones.yaml");
		const prior = parseYaml((await readTextOrNull(file)) ?? "") as {
			tombstones?: unknown[];
		} | null;
		const next = { tombstones: [...(prior?.tombstones ?? []), ...plan.tombstones] };
		await writeInsidePolicy(repoDir, file, stringifyYaml(next));
	}
	for (const id of plan.deleted) {
		const name = files.get(id);
		if (name === undefined) continue;
		await backup(name);
		await fs.rm(path.join(rulesDir, name));
	}
}

/** Appends ingested allow entries, MCP servers and hooks to their policy files (backed up first). */
async function persistStructured(
	repoDir: string,
	policy: Policy,
	plan: StructuredPlan,
	backupRoot: string,
): Promise<void> {
	const docs: { name: string; key: string; items: unknown[]; seed?: Record<string, unknown> }[] = [
		{
			name: "permissions.yaml",
			key: "allow",
			items: plan.allow,
			seed: { posture: "no-prompts", denyFloor: policy.permissions.denyFloor },
		},
		{ name: "mcp.yaml", key: "servers", items: plan.mcp },
		{ name: "hooks.yaml", key: "hooks", items: plan.hooks },
	];
	for (const { name, key, items, seed } of docs) {
		if (items.length === 0) continue;
		const file = path.join(repoDir, "policy", name);
		const text = await readTextOrNull(file);
		if (text !== null) {
			await fs.mkdir(path.join(backupRoot, "policy"), { recursive: true });
			await fs.copyFile(file, path.join(backupRoot, "policy", name));
		}
		// Edit in place so the operator's comments and layout survive; only new items are added.
		await writeInsidePolicy(repoDir, file, appendItems(text, key, items, seed));
	}
}

export interface AcceptHookOptions {
	repoDir?: string;
	id: string;
	lockTimeoutMs?: number;
}

/** Activates a quarantined (pending) hook so it renders on its harnesses. Returns false if none matched. */
export async function handlePolicyAcceptHook(opts: AcceptHookOptions): Promise<boolean> {
	const repoDir = opts.repoDir ?? getSyncRepoDir();
	return withSyncLock(
		repoDir,
		async () => {
			const loaded = await loadPolicy(repoDir);
			if (loaded.kind === "absent") return false;
			const hook = loaded.policy.hooks.find((h) => h.id === opts.id && h.status === "pending");
			if (!hook) return false;
			const file = path.join(repoDir, "policy", "hooks.yaml");
			const text = await readTextOrNull(file);
			const updated = text === null ? null : setHookStatus(text, hook.id, "active");
			if (updated === null) return false;
			const backupRoot = path.join(getStateDir(), "backups", "policy", `accept-${Date.now()}`);
			await fs.mkdir(backupRoot, { recursive: true });
			await fs.copyFile(file, path.join(backupRoot, "hooks.yaml"));
			await writeInsidePolicy(repoDir, file, updated);
			return true;
		},
		{ timeoutMs: opts.lockTimeoutMs },
	);
}

/**
 * Ingests foreign, edited and deleted rule text into policy/ (never losing it), then writes the
 * rendered rules into each enabled harness's config dir (never creating one), under the sync lock.
 * Refuses, writing nothing, when ingest hits a conflict it cannot resolve safely.
 */
export async function handlePolicyApply(opts: PolicyApplyOptions = {}): Promise<ApplyOutcome> {
	const repoDir = opts.repoDir ?? getSyncRepoDir();
	return withSyncLock(
		repoDir,
		async () => {
			let loaded = await loadPolicy(repoDir);
			if (loaded.kind === "absent") return { kind: "applied", changed: [] } as const;
			const dirs = defaultHarnessDirs();
			const ctx = { home: getHomeDir(), os: process.platform };
			const targets = opts.harness ? [opts.harness] : enabledHarnesses();
			const present: HarnessId[] = [];
			for (const h of targets) if (await dirExists(dirs[h])) present.push(h);
			const renderAll = (l: typeof loaded & { kind: "loaded" }) =>
				present.map((h) => renderRules(l.policy, h, l.machine, ctx));
			let rendered = renderAll(loaded);
			const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
			const backupRoot = path.join(getStateDir(), "backups", "policy", `${stamp}-${process.pid}`);
			const ledgerFile = path.join(getStateDir(), "policy-ledger.json");
			const ledger = await readLedger(ledgerFile);
			const host = loaded.machine?.hostname ?? os.hostname();
			const plan = await planIngest(loaded.policy, rendered, {
				...ctx,
				dirs,
				ledger,
				host,
				machine: loaded.machine,
			});
			if (plan.conflicts.length > 0) return { kind: "foreign", files: plan.conflicts };
			const structured = await planStructuredIngest(loaded.policy, ctx.home, host, {
				harness: opts.harness,
			});
			if (hasIngest(plan) || hasStructured(structured)) {
				if (hasIngest(plan)) await persistIngest(repoDir, plan, backupRoot);
				await persistStructured(repoDir, loaded.policy, structured, backupRoot);
				const reloaded = await loadPolicy(repoDir);
				if (reloaded.kind === "absent") throw new Error("policy vanished during ingest");
				loaded = reloaded;
				rendered = renderAll(loaded);
			}
			const renderCtx = {
				machine: loaded.machine,
				...ctx,
				keepLocalMcp: structured.heldMcp,
			};
			const skillPlan = skillPlanFor(loaded.policy, ctx.home, present);
			const extraFiles = present.flatMap((h) => renderHarness(h, loaded.policy, renderCtx).files);
			const skipped = targets.filter((h) => !present.includes(h));
			const outcome = await applyPolicy(loaded.policy, rendered, {
				dirs,
				backupRoot,
				extraFiles,
				absorbed: plan.absorbed,
				retire: plan.deleted,
			});
			if (outcome.kind !== "applied") return outcome;
			const skills = skillPlan.length > 0 ? await applySkillExposure(skillPlan) : undefined;
			for (const r of rendered) {
				ledger[path.join(dirs[r.harness], r.relPath)] = ledgerEntry(r.content);
			}
			await writeLedger(ledgerFile, ledger);
			const { added, updated, tombstoned } = plan;
			const report = structuredReport(structured);
			return {
				...outcome,
				...(skills ? { skills } : {}),
				skipped,
				...(added.length + updated.length + tombstoned.length === 0
					? {}
					: { ingested: { added, updated, tombstoned } }),
				...(report === null ? {} : { structured: report }),
			};
		},
		{ timeoutMs: opts.lockTimeoutMs },
	);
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

function formatImportSummary(report: PolicyImportResult): string[] {
	const unparsed = report.permissions.denies.filter((d) => d.entry.startsWith("unparsed"));
	const n = report.merged.length;
	const { moved, failed, skipped } = report.secrets;
	return [
		pc.green(`Imported ${n} fragment${n === 1 ? "" : "s"} into policy/rules (not committed).`),
		...moved.map((m) =>
			pc.green(
				`  secret moved to the encrypted store: ${m} (export ${m} before launching the harness; runtime injection from the store is not implemented yet)`,
			),
		),
		...(report.secretBackupDir
			? [
					pc.yellow(
						`  plaintext pre-rewrite copies (mode 600, contain the secrets) are in ${report.secretBackupDir}; delete them once verified`,
					),
				]
			: []),
		...failed.map((f) => pc.red(`  secret NOT moved: ${f.name} (${f.reason})`)),
		...skipped.map((f) => pc.yellow(`  secret left in place: ${f.name} (${f.reason})`)),
		`${report.duplicatesCollapsed.length} duplicate(s) collapsed, ${report.unmapped.length} unmapped.`,
		...report.unmapped.map((u) => pc.yellow(`  unmapped: ${u}`)),
		...unparsed.map((d) => pc.yellow(`  review ${d.harness}: ${d.entry}`)),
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

function repoOption(): Option {
	return new Option("--repo <dir>", "Sync repo directory (default: ~/.ai-sync)").hideHelp();
}

export function registerPolicyCommand(program: Command, io: PolicyIo = defaultIo): void {
	const policy = program.command("policy").description("Cross-harness policy commands");

	policy
		.command("import")
		.description(
			"Build policy/rules from existing harness rule files and ~/.agent-rules. Inline MCP secrets are only reported by name unless --move-secrets is given.",
		)
		.addOption(repoOption())
		.option(
			"--move-secrets",
			"Move inline MCP env secrets into the encrypted store and leave a reference in the local config (Claude/Pi: ${NAME}, OpenCode: {env:NAME}). Nothing exports store values into the environment yet: export each referenced variable yourself or the MCP server loses its credential",
			false,
		)
		.action(async (opts: { repo?: string; moveSecrets?: boolean }) => {
			try {
				const report = await handlePolicyImport({
					repoDir: opts.repo,
					moveSecrets: opts.moveSecrets === true,
					lockTimeoutMs: io.lockTimeoutMs,
				});
				for (const line of formatImportSummary(report)) io.out(line);
				process.exitCode = report.secrets.failed.length > 0 ? EXIT_ERROR : 0;
			} catch (error) {
				fail(io, "Policy import", error);
			}
		});

	policy
		.command("accept-hook <id>")
		.description("Activate a quarantined (pending) ingested hook so it renders on its harnesses")
		.addOption(repoOption())
		.action(async (id: string, opts: { repo?: string }) => {
			try {
				const ok = await handlePolicyAcceptHook({
					repoDir: opts.repo,
					id,
					lockTimeoutMs: io.lockTimeoutMs,
				});
				if (ok) io.out(pc.green(`Hook ${id} accepted; run \`ai-sync policy apply\`.`));
				else {
					io.err(pc.red(`No pending hook with id ${id}.`));
					process.exitCode = EXIT_ERROR;
				}
			} catch (error) {
				fail(io, "Policy accept-hook", error);
			}
		});

	policy
		.command("diff")
		.description("Show what differs between disk and the rendered policy (exit 1 on difference)")
		.option("--harness <id>", `Only this harness (${HARNESS_ORDER.join("|")})`)
		.option("--json", "Print machine-readable JSON to stdout", false)
		.addOption(repoOption())
		.action(async (opts: { harness?: string; json: boolean; repo?: string }) => {
			try {
				const report = await handlePolicyDiff({
					repoDir: opts.repo,
					harness: parseHarness(opts.harness),
				});
				if (opts.json) io.out(JSON.stringify(report, null, 2));
				else for (const line of formatDiffTable(report)) io.out(line);
				process.exitCode = diffExitCode(report);
			} catch (error) {
				fail(io, "Policy diff", error);
			}
		});

	policy
		.command("apply")
		.description(
			"Ingest foreign rule text, then write the rendered rules to each harness (exit 1 on conflict)",
		)
		.option("--harness <id>", `Only this harness (${HARNESS_ORDER.join("|")})`)
		.addOption(repoOption())
		.action(async (opts: { harness?: string; repo?: string }) => {
			try {
				const outcome = await handlePolicyApply({
					repoDir: opts.repo,
					harness: parseHarness(opts.harness),
					lockTimeoutMs: io.lockTimeoutMs,
				});
				if (outcome.kind === "foreign") {
					io.err(pc.red("Policy apply refused: foreign content could not be ingested safely."));
					for (const f of outcome.files) io.err(`  ${f.path}: ${f.firstLine}`);
					io.err("Nothing was written; resolve the conflict above and run apply again.");
					process.exitCode = EXIT_ERROR;
					return;
				}
				const n = outcome.changed.length;
				const ing = outcome.ingested;
				const reported = outcome.structured;
				const repeatable = new Set(reported?.repeatable ?? []);
				const stateFile = path.join(getStateDir(), "policy-reported.json");
				// A state-file failure must not hide the report or fail an apply that already wrote files.
				const printRepeatable = await shouldReport(stateFile, reported?.repeatable ?? []).catch(
					() => true,
				);
				for (const line of reported?.lines ?? []) {
					if (printRepeatable || !repeatable.has(line)) io.out(pc.yellow(line));
				}
				if (ing) {
					const counts = `${ing.added.length} added, ${ing.updated.length} updated, ${ing.tombstoned.length} tombstoned`;
					io.out(pc.cyan(`Ingested: ${counts} (policy/ not committed).`));
				}
				io.out(pc.green(`Applied policy: ${n} file${n === 1 ? "" : "s"} changed.`));
				for (const f of outcome.changed) io.out(`  ${f}`);
				for (const h of outcome.skipped ?? []) {
					io.out(pc.yellow(`  skipped ${h}: config dir not found (rules and floor not applied)`));
				}
				const sk = outcome.skills;
				for (const c of sk?.conflicts ?? []) io.err(pc.red(`  skill ${c}: differs, left in place`));
				process.exitCode = (sk?.conflicts.length ?? 0) > 0 ? EXIT_ERROR : 0;
			} catch (error) {
				if (error instanceof LockBusyError) reportLockBusy(error, "Policy apply");
				else fail(io, "Policy apply", error);
			}
		});
}
