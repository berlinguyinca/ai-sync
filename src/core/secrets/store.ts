/**
 * Encrypted secret store (sops + age).
 *
 * Public API (also used by #93 to move inline secrets into the store):
 *   getSecret(name, ctx)       env var -> decrypted store -> local 600 file
 *   setSecret(name, value, ctx) encrypt into policy/secrets.enc.yaml
 *   listSecretNames(ctx)       names only (keys are plaintext in the file)
 *
 * Plaintext lives only in memory and in pipes to/from the `sops` child:
 * values travel over stdin/stdout, never argv, never a temp file, and are
 * never put in error messages. `sops` is resolved from PATH.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as YAML from "yaml";

export const SECRETS_FILE = path.join("policy", "secrets.enc.yaml");
export const RECIPIENTS_FILE = path.join("policy", "age-recipients.txt");
export const LOCAL_SECRETS_FILE = "secrets.local.yaml";

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RECIPIENT_RE = /^age1[a-z0-9]+$/;

export interface SecretsContext {
	/** Sync repo work tree containing policy/. */
	repoDir: string;
	/** Home dir; used to derive the state dir when `stateDir` is absent. */
	home: string;
	/** Machine-local state dir (default: $XDG_STATE_HOME or <home>/.local/state, + /ai-sync). */
	stateDir?: string;
	/** age identity file for decryption (default: $SOPS_AGE_KEY_FILE, else <stateDir>/age-key.txt). */
	keyFile?: string;
}

export class SecretsUnavailableError extends Error {
	constructor(message = "sops is not installed or not on PATH") {
		super(
			`${message}. Install sops (https://github.com/getsops/sops/releases) and age (https://github.com/FiloSottile/age/releases).`,
		);
		this.name = "SecretsUnavailableError";
	}
}

/** Bad name, missing/invalid recipients, unsafe local file, or sops failure. Never carries values. */
export class SecretsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SecretsError";
	}
}

function stateDirOf(ctx: SecretsContext): string {
	if (ctx.stateDir) return ctx.stateDir;
	const base = process.env.XDG_STATE_HOME || path.join(ctx.home, ".local", "state");
	return path.join(base, "ai-sync");
}

const RESERVED_NAMES = new Set(["sops", "__proto__", "constructor", "prototype"]);

function assertName(name: string): void {
	if (!NAME_RE.test(name) || RESERVED_NAMES.has(name) || name in Object.prototype) {
		throw new SecretsError("invalid secret name (expected [A-Za-z_][A-Za-z0-9_]*)");
	}
}

interface SopsResult {
	stdout: string;
	stderr: string;
	code: number;
}

function runSops(
	args: string[],
	input: string | undefined,
	ctx: SecretsContext,
): Promise<SopsResult> {
	const env: NodeJS.ProcessEnv = { ...process.env };
	env.SOPS_AGE_KEY_FILE =
		ctx.keyFile ?? process.env.SOPS_AGE_KEY_FILE ?? path.join(stateDirOf(ctx), "age-key.txt");
	return new Promise((resolve, reject) => {
		// Neutral cwd plus an explicit empty --config so no .sops.yaml in the (synced, untrusted)
		// repo or its parents can change encryption options (e.g. unencrypted_regex).
		const child = spawn("sops", ["--config", "/dev/null", ...args], {
			cwd: path.parse(process.cwd()).root,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (d: string) => {
			stdout += d;
		});
		child.stderr.setEncoding("utf8").on("data", (d: string) => {
			stderr += d;
		});
		child.on("error", (err: NodeJS.ErrnoException) => {
			reject(err.code === "ENOENT" ? new SecretsUnavailableError() : err);
		});
		child.on("close", (code) => resolve({ stdout, stderr, code: code ?? 1 }));
		child.stdin.on("error", () => {});
		child.stdin.end(input ?? "");
	});
}

function failure(action: string, r: SopsResult, redact: string[] = []): SecretsError {
	let detail = r.stderr.trim();
	for (const v of redact) if (v) detail = detail.split(v).join("[redacted]");
	detail = detail.slice(0, 300);
	return new SecretsError(`sops ${action} failed (exit ${r.code})${detail ? `: ${detail}` : ""}`);
}

function readRecipients(repoDir: string): string[] {
	const file = path.join(repoDir, RECIPIENTS_FILE);
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			throw new SecretsError(`age recipients file is required: ${RECIPIENTS_FILE}`);
		}
		throw err;
	}
	const keys = raw
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith("#"));
	if (keys.length === 0) throw new SecretsError(`${RECIPIENTS_FILE} has no age recipients`);
	for (const k of keys) {
		if (!RECIPIENT_RE.test(k))
			throw new SecretsError(`${RECIPIENTS_FILE} has an invalid age recipient`);
	}
	return keys;
}

/** Parse YAML without ever surfacing the library message (it quotes the offending source line). */
function parseYamlSafe(raw: string, what: string): unknown {
	try {
		return YAML.parse(raw);
	} catch {
		throw new SecretsError(`${what} is not valid YAML`);
	}
}

function readStoreDoc(ctx: SecretsContext): Record<string, unknown> | undefined {
	const file = path.join(ctx.repoDir, SECRETS_FILE);
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
	const doc: unknown = parseYamlSafe(raw, SECRETS_FILE);
	if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
		throw new SecretsError(`${SECRETS_FILE} is not a YAML mapping`);
	}
	return doc as Record<string, unknown>;
}

async function decryptStore(ctx: SecretsContext): Promise<Record<string, string>> {
	const r = await runSops(
		[
			"--decrypt",
			"--input-type",
			"yaml",
			"--output-type",
			"yaml",
			path.join(ctx.repoDir, SECRETS_FILE),
		],
		undefined,
		ctx,
	);
	if (r.code !== 0) throw failure("decrypt", r);
	const doc: unknown = parseYamlSafe(r.stdout, "decrypted secrets");
	const out: Record<string, string> = Object.create(null);
	if (doc && typeof doc === "object") {
		for (const [k, v] of Object.entries(doc as Record<string, unknown>)) {
			if (typeof v !== "string") {
				throw new SecretsError(
					`${SECRETS_FILE} has a non-string entry; only string secrets are supported`,
				);
			}
			out[k] = v;
		}
	}
	return out;
}

function readLocal(ctx: SecretsContext): Record<string, unknown> | undefined {
	const file = path.join(stateDirOf(ctx), LOCAL_SECRETS_FILE);
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
	let raw: string;
	try {
		const st = fs.fstatSync(fd);
		if ((st.mode & 0o077) !== 0) {
			throw new SecretsError(
				`${LOCAL_SECRETS_FILE} must not be accessible by group/others (mode ${(st.mode & 0o777).toString(8)}); run chmod 600`,
			);
		}
		raw = fs.readFileSync(fd, "utf8");
	} finally {
		fs.closeSync(fd);
	}
	const doc: unknown = parseYamlSafe(raw, LOCAL_SECRETS_FILE);
	return doc && typeof doc === "object" && !Array.isArray(doc)
		? (doc as Record<string, unknown>)
		: {};
}

/** Names present in the encrypted store (keys are plaintext in the file; no decryption needed). */
export async function listSecretNames(ctx: SecretsContext): Promise<string[]> {
	const doc = readStoreDoc(ctx);
	return doc ? Object.keys(doc).filter((k) => k !== "sops") : [];
}

/** Resolve a secret: env var, then encrypted store, then local mode-600 file. */
export async function getSecret(name: string, ctx: SecretsContext): Promise<string | undefined> {
	assertName(name);
	const fromEnv = process.env[name];
	if (fromEnv) return fromEnv;

	const doc = readStoreDoc(ctx);
	if (doc && Object.hasOwn(doc, name)) {
		const decrypted = await decryptStore(ctx);
		if (Object.hasOwn(decrypted, name)) return decrypted[name];
	}

	const local = readLocal(ctx);
	const v = local && Object.hasOwn(local, name) ? local[name] : undefined;
	return typeof v === "string" ? v : undefined;
}

/** Add or replace a secret in policy/secrets.enc.yaml, encrypted to every recipient. */
export async function setSecret(name: string, value: string, ctx: SecretsContext): Promise<void> {
	assertName(name);
	const recipients = readRecipients(ctx.repoDir);
	const existing = readStoreDoc(ctx) ? await decryptStore(ctx) : {};
	const next: Record<string, string> = { ...existing, [name]: value };
	const plaintext = YAML.stringify(next);
	const redact = Object.values(next);

	const r = await runSops(
		[
			"encrypt",
			"--age",
			recipients.join(","),
			"--input-type",
			"yaml",
			"--output-type",
			"yaml",
			"--filename-override",
			"secrets.enc.yaml",
		],
		plaintext,
		ctx,
	);
	if (r.code !== 0) throw failure("encrypt", r, redact);

	const dest = path.join(ctx.repoDir, SECRETS_FILE);
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	const tmp = `${dest}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
	try {
		fs.writeFileSync(tmp, r.stdout, { mode: 0o600, flag: "wx" });
		fs.renameSync(tmp, dest);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}
