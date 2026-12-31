import { lintSource } from "@secretlint/core";
import { creator as recommendPreset } from "@secretlint/secretlint-rule-preset-recommend";

/** One detected secret. Deliberately carries no matched value or message. */
export interface SecretFinding {
	path: string;
	line: number;
	ruleId: string;
}

export interface SecretScanResult {
	findings: SecretFinding[];
	/** Paths not scanned (binary or too large). */
	skipped: string[];
}

export interface ScanFile {
	path: string;
	content: string;
}

/** Files larger than this (UTF-8 bytes) are skipped. */
export const MAX_SCAN_BYTES = 1024 * 1024;

// Same line-break rule secretlint uses when computing line numbers.
const LINE_BREAK = /\r\n|\r|\n|\u2028|\u2029/;
const ALLOW_MARKER = "ai-sync:allow-secret";

type CoreConfig = Parameters<typeof lintSource>[0]["options"]["config"];

const CONFIG: CoreConfig = {
	rules: [{ id: "@secretlint/secretlint-rule-preset-recommend", rule: recommendPreset }],
};

/** Slack webhook made only of zeros and x's, as written in documentation. Never a credential. */
const PLACEHOLDER = /^(?:https:\/\/)?hooks\.slack\.com\/services\/T0+\/B0+\/[xX]+$/;

function isBinary(content: string): boolean {
	return content.includes("\u0000");
}

function isAllowed(line: string | undefined, ruleId: string): boolean {
	if (line === undefined) return false;
	const at = line.indexOf(`${ALLOW_MARKER} ${ruleId}`);
	if (at < 0) return false;
	const next = line[at + ALLOW_MARKER.length + 1 + ruleId.length];
	return next === undefined || /\s/.test(next);
}

async function scanOne(file: ScanFile): Promise<SecretFinding[]> {
	const result = await lintSource({
		source: { content: file.content, filePath: file.path, contentType: "text" },
		options: { config: CONFIG, maskSecrets: true, noPhysicFilePath: true },
	});
	const lines = file.content.split(LINE_BREAK);
	const findings: SecretFinding[] = [];
	for (const m of result.messages) {
		const line = m.loc.start.line;
		if (isAllowed(lines[line - 1], m.ruleId)) continue;
		if (PLACEHOLDER.test(file.content.slice(m.range[0], m.range[1]))) continue;
		findings.push({ path: file.path, line, ruleId: m.ruleId });
	}
	return findings;
}

/**
 * Scan in-memory files for secrets with secretlint's recommended preset.
 * Findings never include the secret value, the rule message or any file content.
 */
export async function scanForSecrets(files: readonly ScanFile[]): Promise<SecretScanResult> {
	const findings: SecretFinding[] = [];
	const skipped: string[] = [];
	for (const file of files) {
		if (Buffer.byteLength(file.content) > MAX_SCAN_BYTES || isBinary(file.content)) {
			skipped.push(file.path);
			continue;
		}
		try {
			findings.push(...(await scanOne(file)));
		} catch {
			// Fixed behavior: never surface library error text (it could embed content).
			skipped.push(file.path);
		}
	}
	return { findings, skipped };
}
