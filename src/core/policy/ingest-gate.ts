import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gitClient } from "../../git/client.js";
import { addFiles, commitFiles, fetchAndRebase, pushToRemote } from "../../git/repo.js";
import { getStateDir } from "../../platform/paths.js";
import { type MergeConfig, tryAiMerge } from "../merge/index.js";
import type { MergeResolver } from "../merge/resolver.js";
import { loadPolicy } from "./load.js";

/**
 * Head gate for ingest (spec §Calls, §Ingest contradictions): a machine may only delete or alter
 * policy items while it is at the remote HEAD. A lagging machine pulls first; a push that loses a
 * race is rebased, and conflicting `policy/` edits go to the AI merge resolver whose output must
 * pass `loadPolicy`. Any failure keeps the last good commit and records `conflict.json`.
 * The caller holds the sync lock.
 */

export type GateOutcome =
	| { kind: "ok" }
	| { kind: "pulled-first" }
	| { kind: "conflict"; files: string[]; recorded: string };

export interface GateContext {
	repoDir: string;
	/** Runs ingest against the work tree (writes `policy/`). Called only once at remote HEAD. */
	ingest: () => Promise<unknown>;
	remote?: string;
	branch?: string;
	/** AI merge for conflicting `policy/` files; without it any conflict is recorded and stops. */
	merge?: { config: MergeConfig; resolver: MergeResolver; envName?: string };
	/** Where `conflict.json` goes (default `getStateDir()`). */
	stateDir?: string;
	commitMessage?: string;
}

type Reconciled =
	| { kind: "unchanged" | "pulled" }
	| { kind: "conflict"; files: string[]; reason: string };

const MARKER = /^(<{7}|={7}|>{7})( |$)/m;

async function remoteHead(repoDir: string, remote: string, branch: string): Promise<string | null> {
	const out = await gitClient(repoDir).raw(["ls-remote", remote, `refs/heads/${branch}`]);
	return out.trim().split(/\s+/)[0] || null;
}

async function showStage(repoDir: string, stage: 1 | 2 | 3, file: string): Promise<string | null> {
	try {
		return await gitClient(repoDir).raw(["show", `:${stage}:${file}`]);
	} catch {
		return null;
	}
}

async function abortMerge(repoDir: string): Promise<void> {
	try {
		await gitClient(repoDir).raw(["merge", "--abort"]);
	} catch {
		// no merge in progress
	}
}

const AI_MERGEABLE = /^policy\/rules\/[^/]+\.md$/;
const oneLine = (e: unknown): string =>
	(e instanceof Error ? e.message : String(e)).split("\n")[0]?.slice(0, 200) ?? "unknown error";

/**
 * Merges `remote/branch` with a merge commit, resolving conflicted rule fragments by AI merge.
 * Only `policy/rules/*.md` goes to the resolver: permissions, hooks, MCP, skills and tombstones
 * are security-relevant and conflicts there are recorded for a human. Always leaves no merge
 * in progress on failure.
 */
async function mergeWithResolver(ctx: GateContext, files: string[]): Promise<Reconciled> {
	const { repoDir } = ctx;
	const git = gitClient(repoDir);
	const fail = async (reason: string): Promise<Reconciled> => {
		await abortMerge(repoDir);
		return { kind: "conflict", files, reason };
	};
	if (!ctx.merge) return { kind: "conflict", files, reason: "no AI merge resolver configured" };
	if (files.some((f) => !AI_MERGEABLE.test(f))) {
		return { kind: "conflict", files, reason: "conflict outside policy/rules (not AI-mergeable)" };
	}
	try {
		try {
			await git.raw([
				"merge",
				"--no-ff",
				"--no-commit",
				`${ctx.remote ?? "origin"}/${ctx.branch ?? "main"}`,
			]);
		} catch {
			// conflicts leave the merge in progress; checked below
		}
		const unmerged = (await git.raw(["diff", "--name-only", "--diff-filter=U"]))
			.split("\n")
			.filter(Boolean);
		if (unmerged.length === 0 && !(await mergeInProgress(repoDir))) {
			return await fail("git merge failed before producing conflicts");
		}
		if (unmerged.some((f) => !AI_MERGEABLE.test(f))) {
			return await fail("merge conflict outside policy/rules (not AI-mergeable)");
		}
		const config = { ...ctx.merge.config, autoApply: true };
		for (const file of unmerged) {
			const [base, local, theirs] = await Promise.all([
				showStage(repoDir, 1, file),
				showStage(repoDir, 2, file),
				showStage(repoDir, 3, file),
			]);
			if (local === null || theirs === null) return await fail(`${file} was deleted on one side`);
			const res = await tryAiMerge(
				{ relativePath: file, envName: ctx.merge.envName ?? "policy", base, local, remote: theirs },
				{ config, resolver: ctx.merge.resolver, syncRepoDir: repoDir },
			);
			if (res.kind !== "applied") {
				return await fail(
					`AI merge of ${file}: ${res.kind === "fallback" ? oneLine(res.reason) : "not applied"}`,
				);
			}
			if (MARKER.test(res.mergedContent)) {
				return await fail(`AI merge of ${file} left conflict markers`);
			}
			await fs.writeFile(path.join(repoDir, file), res.mergedContent);
			await git.add(file);
		}
		try {
			await loadPolicy(repoDir);
		} catch (error) {
			const n = (error as { issues?: unknown[] }).issues?.length;
			return await fail(`merged policy failed validation${n ? ` (${n} issues)` : ""}`);
		}
		await git.raw(["commit", "--no-edit"]);
		return { kind: "pulled" };
	} catch (error) {
		return await fail(`merge failed: ${oneLine(error)}`);
	}
}

async function mergeInProgress(repoDir: string): Promise<boolean> {
	const p = (await gitClient(repoDir).raw(["rev-parse", "--git-path", "MERGE_HEAD"])).trim();
	try {
		await fs.access(path.resolve(repoDir, p));
		return true;
	} catch {
		return false;
	}
}

async function reconcile(ctx: GateContext): Promise<Reconciled> {
	let out: Awaited<ReturnType<typeof fetchAndRebase>>;
	try {
		out = await fetchAndRebase(ctx.repoDir, ctx.remote ?? "origin", ctx.branch ?? "main");
	} catch (error) {
		return { kind: "conflict", files: [], reason: `fetch/rebase failed: ${oneLine(error)}` };
	}
	if (out.kind === "up-to-date") return { kind: "unchanged" };
	if (out.kind === "conflict") return mergeWithResolver(ctx, out.files);
	try {
		await loadPolicy(ctx.repoDir);
	} catch {
		return { kind: "conflict", files: [], reason: "rebased policy failed validation" };
	}
	return { kind: "pulled" };
}

async function record(
	ctx: GateContext,
	stage: string,
	files: string[],
	reason: string,
): Promise<GateOutcome> {
	const dir = ctx.stateDir ?? getStateDir();
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const recorded = path.join(dir, "conflict.json");
	const body = { recordedAt: new Date().toISOString(), stage, files, reason };
	await fs.writeFile(recorded, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
	return { kind: "conflict", files, recorded };
}

async function commitPolicyChanges(ctx: GateContext): Promise<boolean> {
	const status = await gitClient(ctx.repoDir).raw(["status", "--porcelain", "--", "policy"]);
	const changed = status
		.split("\n")
		.filter(Boolean)
		.map((l) => l.slice(3).replace(/^"|"$/g, ""));
	if (changed.length === 0) return false;
	await addFiles(ctx.repoDir, changed);
	await commitFiles(ctx.repoDir, ctx.commitMessage ?? "chore(policy): ingest rule edits");
	return true;
}

/** Pulls first when behind the remote HEAD, ingests, commits and pushes; conflicts are recorded. */
export async function ingestWithHeadGate(ctx: GateContext): Promise<GateOutcome> {
	const remote = ctx.remote ?? "origin";
	const branch = ctx.branch ?? "main";
	let pulledFirst = false;
	const head = await remoteHead(ctx.repoDir, remote, branch);
	const local = (await gitClient(ctx.repoDir).revparse(["HEAD"])).trim();
	if (head !== null && head !== local) {
		const r = await reconcile(ctx);
		if (r.kind === "conflict") return record(ctx, "pull", r.files, r.reason);
		pulledFirst = r.kind === "pulled";
	}
	await ctx.ingest();
	if (await commitPolicyChanges(ctx)) {
		try {
			await pushToRemote(ctx.repoDir, remote, branch);
		} catch (error) {
			const r = await reconcile(ctx);
			if (r.kind === "conflict") return record(ctx, "push", r.files, r.reason);
			if (r.kind === "unchanged") throw error;
			try {
				await pushToRemote(ctx.repoDir, remote, branch);
			} catch {
				return record(ctx, "push", [], "push rejected again after rebase (remote moved)");
			}
		}
	}
	return pulledFirst ? { kind: "pulled-first" } : { kind: "ok" };
}
