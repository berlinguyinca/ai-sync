import type { Command } from "commander";
import pc from "picocolors";
import { scanHistory, writeHistoryReport } from "../../core/secrets/history-scan.js";
import { getSyncRepoDir } from "../../platform/paths.js";

export interface ScanHistoryOptions {
	json: boolean;
}

/** Read-only history scan. Exit 1 when any secret is found, 2 on failure. */
export async function handleScanHistory(
	opts: ScanHistoryOptions,
	repoDir: string = getSyncRepoDir(),
): Promise<void> {
	try {
		const result = await scanHistory(repoDir);
		const report = writeHistoryReport(result, repoDir);
		if (opts.json) {
			console.log(JSON.stringify({ report, ...result }, null, 2));
		} else {
			const perRule = new Map<string, number>();
			for (const f of result.findings) perRule.set(f.ruleId, (perRule.get(f.ruleId) ?? 0) + 1);
			console.log(
				`Scanned ${result.blobs} blob(s) (${result.skipped} skipped): ${result.findings.length} finding(s)`,
			);
			for (const [rule, n] of [...perRule].sort()) console.log(`  ${rule}: ${n}`);
			console.log(`Report: ${report}`);
			if (result.findings.length > 0) {
				console.log(
					pc.yellow("Review the report and decide on rotation; ai-sync never rewrites history."),
				);
			}
		}
		process.exitCode = result.findings.length > 0 ? 1 : 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(pc.red(`secrets scan-history failed: ${message}`));
		process.exitCode = 2;
	}
}

export function registerSecretsCommand(program: Command): void {
	const secrets = program.command("secrets").description("Secret hygiene tools");
	secrets
		.command("scan-history")
		.description("Scan the full sync-repo history for secrets (read-only; report outside the repo)")
		.option("--json", "Print machine-readable JSON to stdout", false)
		.action(async (opts: ScanHistoryOptions) => {
			await handleScanHistory(opts);
		});
}
