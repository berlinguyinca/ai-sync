import type { Command } from "commander";
import { matchDenyFloor } from "../../core/policy/permissions.js";
import type { FloorRule } from "../../core/policy/schema.js";

/**
 * `ai-sync hook deny-floor`: Claude Code PreToolUse hook. Reads the hook payload on stdin;
 * exit 2 blocks the tool call (and holds under bypassPermissions), exit 0 allows it.
 * Fails closed: unparseable or malformed input blocks.
 */

const EXIT_BLOCK = 2;
const provenance = { source: "ai-sync:builtin", addedAt: "2026-11-30T00:00:00Z" };

/** Built-in floor: the hook must not depend on policy loading (latency, fail-open on errors). */
const BUILTIN_FLOOR: FloorRule[] = (
	[
		["rm-root", "rm -rf /"],
		["force-push-main", "git push --force main"],
		["ssh-destructive", "ssh zfs destroy"],
	] as const
).map(([kind, pattern]) => ({ id: kind, kind, pattern, provenance }));

export interface HookResult {
	exit: 0 | 2;
	stderr?: string;
}

const block = (why: string): HookResult => ({
	exit: EXIT_BLOCK,
	stderr: `ai-sync deny-floor: blocked (${why})`,
});

export async function handleDenyFloor(stdin: string): Promise<HookResult> {
	let payload: unknown;
	try {
		payload = JSON.parse(stdin);
	} catch {
		return block("hook input is not valid JSON; failing closed");
	}
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
		return block("hook input is not a JSON object; failing closed");
	}
	const { tool_name, tool_input, cwd } = payload as Record<string, unknown>;
	if (typeof tool_name !== "string") return block("hook input has no tool_name; failing closed");
	if (tool_name !== "Bash") return { exit: 0 };
	const command =
		typeof tool_input === "object" && tool_input !== null
			? (tool_input as Record<string, unknown>).command
			: undefined;
	if (typeof command !== "string") return block("Bash input has no command; failing closed");
	let hit: ReturnType<typeof matchDenyFloor>;
	try {
		hit = matchDenyFloor(command, BUILTIN_FLOOR, {
			cwd: typeof cwd === "string" ? cwd : undefined,
		});
	} catch {
		return block("matcher error; failing closed");
	}
	return hit ? { exit: EXIT_BLOCK, stderr: hit.message } : { exit: 0 };
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf-8");
}

export function registerHookCommand(program: Command): void {
	const hook = program.command("hook").description("Harness hook entry points (internal)");
	hook
		.command("deny-floor")
		// Commander usage errors exit 1 (non-blocking for Claude): never let stray args fail open.
		.allowExcessArguments()
		.allowUnknownOption()
		.description("Claude PreToolUse hook: block deny-floor Bash commands (reads payload on stdin)")
		.action(async () => {
			// Claude only treats exit 2 as blocking: any failure here must also exit 2.
			const result = await readStdin().then(handleDenyFloor, () =>
				block("could not read hook input; failing closed"),
			);
			if (result.stderr) process.stderr.write(`${result.stderr}\n`);
			process.exitCode = result.exit;
		});
}
