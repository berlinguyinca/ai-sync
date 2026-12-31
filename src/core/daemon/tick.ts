import * as fs from "node:fs/promises";
import * as path from "node:path";
import { handlePolicyApply } from "../../cli/commands/policy.js";
import { gitClient } from "../../git/client.js";
import { getClaudeDir, getStateDir } from "../../platform/paths.js";
import { getEnabledEnvironmentInstances } from "../env-config.js";
import type { Environment } from "../environment.js";
import { gateFirstEnables } from "../first-enable.js";
import { LockBusyError, withSyncLock } from "../lock.js";
import { createAdapter } from "../merge/adapters/index.js";
import { loadMergeConfig } from "../merge/config.js";
import { ingestWithHeadGate } from "../policy/ingest-gate.js";
import { type SecretFinding, scanForSecrets } from "../secret-scan.js";
import { unsettledConflicts } from "../settle-conflicts.js";
import { syncPull, syncPush } from "../sync-engine.js";

/**
 * One idempotent daemon iteration (spec §Propagation): under the sync lock, compare
 * `git ls-remote` with the stored HEAD, pull on change, then apply, ingest and push local changes.
 * A scheduler may call it every few minutes; an overlapping tick returns `busy` and changes nothing.
 */
export type TickResult =
	| { kind: "idle" }
	| { kind: "pulled"; head: string }
	| { kind: "pushed"; files: number }
	| { kind: "busy" }
	| { kind: "conflict"; files: string[]; recorded?: string }
	/** A secret was found in content a push would publish. Nothing was pushed; fix it, do not retry. */
	| { kind: "blocked"; findings: SecretFinding[] }
	| { kind: "error"; message: string };

export interface TickContext {
	repoDir: string;
	claudeDir?: string;
	environments?: Environment[];
	remote?: string;
	branch?: string;
	/** Machine-local state dir (default `getStateDir()`); holds `daemon-state.json`. */
	stateDir?: string;
	/** How long to wait for the sync lock before reporting `busy` (default 1s). */
	lockTimeoutMs?: number;
}

export interface DaemonState {
	lastRemoteHead?: string;
	lastTickAt?: string;
	lastResult?: TickResult["kind"];
	lastError?: string;
}

const STATE_FILE = "daemon-state.json";

export async function readDaemonState(stateDir: string = getStateDir()): Promise<DaemonState> {
	try {
		const parsed: unknown = JSON.parse(await fs.readFile(path.join(stateDir, STATE_FILE), "utf-8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		const raw = parsed as Record<string, unknown>;
		const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
		return {
			lastRemoteHead: str(raw.lastRemoteHead),
			lastTickAt: str(raw.lastTickAt),
			lastResult: str(raw.lastResult) as DaemonState["lastResult"],
			lastError: str(raw.lastError),
		};
	} catch {
		return {}; // missing or corrupt: the next tick simply pulls
	}
}

async function writeDaemonState(stateDir: string, state: DaemonState): Promise<void> {
	await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
	const file = path.join(stateDir, STATE_FILE);
	const tmp = `${file}.${process.pid}.tmp`;
	await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	await fs.rename(tmp, file);
}

async function remoteHead(repoDir: string, remote: string, branch: string): Promise<string | null> {
	const out = await gitClient(repoDir).raw(["ls-remote", remote, `refs/heads/${branch}`]);
	return out.trim().split(/\s+/)[0] || null;
}

/** Thrown inside the ingest step so the gate never commits or pushes the offending edits. */
class IngestBlocked extends Error {
	constructor(readonly result: Extract<TickResult, { kind: "blocked" | "conflict" }>) {
		super("ingest blocked");
	}
}

/** Repo-relative paths under `policy/` that the gate is about to commit and push. */
async function changedPolicyFiles(repoDir: string): Promise<string[]> {
	const out = await gitClient(repoDir).raw(["status", "--porcelain", "-uall", "--", "policy"]);
	return out
		.split("\n")
		.filter(Boolean)
		.map((l) => l.slice(3).replace(/^"|"$/g, ""));
}

/** Applies policy and ingests hand edits; refuses (throws) on foreign content or secrets. */
async function applyAndScan(repoDir: string, lockTimeoutMs: number): Promise<number> {
	const outcome = await handlePolicyApply({ repoDir, lockTimeoutMs });
	if (outcome.kind === "foreign") {
		throw new IngestBlocked({ kind: "conflict", files: outcome.files.map((f) => f.path) });
	}
	const changed = await changedPolicyFiles(repoDir);
	const files = await Promise.all(
		changed.map(async (p) => ({
			path: p,
			content: await fs.readFile(path.join(repoDir, p), "utf-8"),
		})),
	);
	const scan = await scanForSecrets(files);
	if (scan.findings.length > 0) {
		throw new IngestBlocked({ kind: "blocked", findings: scan.findings });
	}
	return changed.length;
}

async function loadMerge(repoDir: string) {
	try {
		const config = await loadMergeConfig(repoDir);
		return config.enabled ? { config, resolver: createAdapter(config.resolver) } : undefined;
	} catch {
		// invalid config or adapter: AI merge stays off
		return undefined;
	}
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function runTick(ctx: TickContext, state: DaemonState): Promise<TickResult> {
	const remote = ctx.remote ?? "origin";
	const branch = ctx.branch ?? "main";
	const lockTimeoutMs = ctx.lockTimeoutMs ?? 1000;
	const enabled = ctx.environments ?? getEnabledEnvironmentInstances();
	const claudeDir = ctx.claudeDir ?? getClaudeDir();
	const first = await gateFirstEnables(enabled, ctx.repoDir, undefined, claudeDir);
	// A held environment is neither pulled into nor pushed; the healthy ones keep syncing and the
	// hold is reported once the run completes (and again on every tick, since it is re-gated).
	const environments = first.pullable;
	const held = (result: TickResult): TickResult => {
		if (first.findings.length > 0) return { kind: "blocked", findings: first.findings };
		if (Object.keys(first.errors).length > 0) {
			const detail = Object.entries(first.errors).map(([k, v]) => `${k}: ${v}`);
			return { kind: "error", message: `first enable held (${detail.join("; ")})` };
		}
		return result;
	};
	if (first.unmerged.length > 0) return { kind: "conflict", files: first.unmerged };
	const seen = await remoteHead(ctx.repoDir, remote, branch);
	let pulledHead: string | undefined;

	if (seen !== null && seen !== state.lastRemoteHead) {
		const pull = await syncPull({
			claudeDir,
			syncRepoDir: ctx.repoDir,
			environments,
			noProvision: true,
		});
		if (pull.conflict) return { kind: "conflict", files: pull.conflict.files };
		if (pull.errors) {
			// Partial apply is a failure: lastRemoteHead stays put so the next tick retries.
			const detail = Object.entries(pull.errors).map(([k, v]) => `${k}: ${v}`);
			return { kind: "error", message: `pull applied partially (${detail.join("; ")})` };
		}
		if (pull.conflicts?.length) {
			// Both sides changed a file: local copy was kept. Never publish over it unattended.
			return { kind: "conflict", files: pull.conflicts.map((c) => c.path) };
		}
		pulledHead = seen;
	}

	// Checked after the pull, so other machines' changes keep arriving while a conflict is held.
	const unsettled = await unsettledConflicts(ctx.repoDir, claudeDir, environments);
	if (unsettled.secretFindings) return { kind: "blocked", findings: unsettled.secretFindings };
	if (unsettled.files.length > 0) return { kind: "conflict", files: unsettled.files };

	let ingested = 0;
	const gate = await ingestWithHeadGate({
		repoDir: ctx.repoDir,
		remote,
		branch,
		ingest: async () => {
			ingested = await applyAndScan(ctx.repoDir, lockTimeoutMs);
		},
		merge: await loadMerge(ctx.repoDir),
		stateDir: ctx.stateDir,
	});
	if (gate.kind === "conflict")
		return { kind: "conflict", files: gate.files, recorded: gate.recorded };

	const push = await syncPush({
		claudeDir,
		syncRepoDir: ctx.repoDir,
		environments,
		skipDiscovery: true,
	});
	if (push.secretFindings) return { kind: "blocked", findings: push.secretFindings };
	if (push.errors) {
		const detail = Object.entries(push.errors).map(([k, v]) => `${k}: ${v}`);
		return { kind: "error", message: `push failed (${detail.join("; ")})` };
	}

	const files = ingested + (push.pushed ? push.filesUpdated : 0);
	// Store the head we hold, never a re-queried remote: a commit that landed mid-tick was not
	// applied and must be seen as new by the next tick.
	state.lastRemoteHead = (await gitClient(ctx.repoDir).revparse(["HEAD"])).trim();
	if (files > 0) return held({ kind: "pushed", files });
	if (pulledHead !== undefined || gate.kind === "pulled-first") {
		return held({ kind: "pulled", head: state.lastRemoteHead ?? pulledHead ?? "" });
	}
	return held({ kind: "idle" });
}

/** Runs one tick. Never throws: failures come back as `kind: "error"` and are recorded in state. */
export async function tick(ctx: TickContext): Promise<TickResult> {
	const stateDir = ctx.stateDir ?? getStateDir();
	try {
		return await withSyncLock(
			ctx.repoDir,
			async () => {
				const state = await readDaemonState(stateDir);
				let result: TickResult;
				try {
					result = await runTick(ctx, state);
				} catch (error) {
					result =
						error instanceof IngestBlocked
							? error.result
							: { kind: "error", message: message(error) };
				}
				await writeDaemonState(stateDir, {
					lastRemoteHead: state.lastRemoteHead,
					lastTickAt: new Date().toISOString(),
					lastResult: result.kind,
					...(result.kind === "error" ? { lastError: result.message } : {}),
				});
				return result;
			},
			{ timeoutMs: ctx.lockTimeoutMs ?? 1000 },
		);
	} catch (error) {
		if (error instanceof LockBusyError) return { kind: "busy" };
		return { kind: "error", message: message(error) };
	}
}
