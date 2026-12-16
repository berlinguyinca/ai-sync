import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanForSecrets } from "../../../src/core/secret-scan.js";
import {
	getSecret,
	listSecretNames,
	RECIPIENTS_FILE,
	SECRETS_FILE,
	type SecretsContext,
	SecretsError,
	SecretsUnavailableError,
	setSecret,
} from "../../../src/core/secrets/store.js";

const has = (bin: string): boolean =>
	spawnSync(bin, ["--version"], { stdio: "ignore" }).status === 0 ||
	spawnSync(bin, ["-version"], { stdio: "ignore" }).status === 0;
const haveTools = has("sops") && has("age-keygen");
if (!haveTools) console.warn("SKIP secrets store tests: sops and/or age-keygen not on PATH");

const VALUE = "synthetic-value-7f3a9c1e5b2d4a68";

describe.skipIf(!haveTools)("secrets store (real sops + age)", () => {
	let root: string;
	let ctx: SecretsContext;
	let pub: string;

	beforeEach(() => {
		for (const k of Object.keys(process.env)) if (k.startsWith("T92_")) delete process.env[k];
		root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-secrets-"));
		const home = path.join(root, "home");
		const repoDir = path.join(root, "repo");
		const stateDir = path.join(home, ".local", "state", "ai-sync");
		fs.mkdirSync(path.join(repoDir, "policy"), { recursive: true });
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const keyFile = path.join(stateDir, "age-key.txt");
		execFileSync("age-keygen", ["-o", keyFile], { stdio: "ignore" });
		fs.chmodSync(keyFile, 0o600);
		pub = /public key: (age1\S+)/.exec(fs.readFileSync(keyFile, "utf8"))?.[1] ?? "";
		fs.writeFileSync(path.join(repoDir, RECIPIENTS_FILE), `# machine a\n${pub}\n`);
		ctx = { repoDir, home, stateDir, keyFile };
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it("round-trips and keeps plaintext out of the file", async () => {
		await setSecret("MCP_CONTEXT7_KEY", VALUE, ctx);
		expect(await getSecret("MCP_CONTEXT7_KEY", ctx)).toBe(VALUE);
		const bytes = fs.readFileSync(path.join(ctx.repoDir, SECRETS_FILE));
		expect(bytes.includes(Buffer.from(VALUE))).toBe(false);
		expect(fs.statSync(path.join(ctx.repoDir, SECRETS_FILE)).mode & 0o077).toBe(0);
		expect(
			fs.readdirSync(path.join(ctx.repoDir, "policy")).filter((f) => f.endsWith(".tmp")),
		).toEqual([]);
	});

	it("keeps earlier secrets, lists names, and replaces values", async () => {
		await setSecret("T92_A_KEY", VALUE, ctx);
		await setSecret("T92_B_KEY", `${VALUE}-b`, ctx);
		await setSecret("T92_A_KEY", `${VALUE}-a2`, ctx);
		expect((await listSecretNames(ctx)).sort()).toEqual(["T92_A_KEY", "T92_B_KEY"]);
		expect(await getSecret("T92_A_KEY", ctx)).toBe(`${VALUE}-a2`);
		expect(await getSecret("T92_B_KEY", ctx)).toBe(`${VALUE}-b`);
	});

	it("round-trips awkward values", async () => {
		const odd = "line1\nline2: #x 'q' \"d\" ";
		await setSecret("T92_ODD", odd, ctx);
		expect(await getSecret("T92_ODD", ctx)).toBe(odd);
	});

	it("the encrypted file is not flagged by the secret scanner", async () => {
		await setSecret("T92_K", VALUE, ctx);
		const content = fs.readFileSync(path.join(ctx.repoDir, SECRETS_FILE), "utf8");
		const res = await scanForSecrets([{ path: SECRETS_FILE, content }]);
		expect(res.findings).toEqual([]);
	});

	it("env var wins over the store", async () => {
		await setSecret("T92_ENV_WINS", VALUE, ctx);
		process.env.T92_ENV_WINS = "from-env";
		try {
			expect(await getSecret("T92_ENV_WINS", ctx)).toBe("from-env");
		} finally {
			delete process.env.T92_ENV_WINS;
		}
	});

	it("falls back to the local file when mode is 600, refuses 644", async () => {
		const local = path.join(ctx.stateDir as string, "secrets.local.yaml");
		fs.writeFileSync(local, "T92_LOCAL_ONLY: local-synthetic\n", { mode: 0o644 });
		fs.chmodSync(local, 0o644);
		await expect(getSecret("T92_LOCAL_ONLY", ctx)).rejects.toThrow(SecretsError);
		await expect(getSecret("T92_LOCAL_ONLY", ctx)).rejects.toThrow(/mode 644/);
		fs.chmodSync(local, 0o600);
		expect(await getSecret("T92_LOCAL_ONLY", ctx)).toBe("local-synthetic");
		expect(await getSecret("T92_NOPE_NOT_SET", ctx)).toBeUndefined();
	});

	it("does not leak secret lines from malformed local YAML", async () => {
		const local = path.join(ctx.stateDir as string, "secrets.local.yaml");
		fs.writeFileSync(local, "T92_API_KEY: hunter2secret: [oops\n", { mode: 0o600 });
		const err = await getSecret("T92_API_KEY", ctx).catch((e: Error) => e);
		expect(err).toBeInstanceOf(SecretsError);
		expect((err as Error).message).not.toContain("hunter2secret");
	});

	it("rejects reserved and prototype names", async () => {
		for (const n of ["sops", "__proto__", "constructor", "toString"]) {
			await expect(setSecret(n, VALUE, ctx)).rejects.toThrow(/invalid secret name/);
			await expect(getSecret(n, ctx)).rejects.toThrow(/invalid secret name/);
		}
	});

	it("refuses to rewrite a validly-encrypted store with non-string entries", async () => {
		// Build the store with sops itself so it decrypts cleanly (valid MAC) to a nested value.
		const enc = execFileSync(
			"sops",
			[
				"encrypt",
				"--age",
				pub,
				"--input-type",
				"yaml",
				"--output-type",
				"yaml",
				"--filename-override",
				"s.yaml",
			],
			{ input: "T92_A_KEY: x\nT92_NESTED:\n  n: 1\n", cwd: root },
		);
		fs.writeFileSync(path.join(ctx.repoDir, SECRETS_FILE), enc);
		await expect(setSecret("T92_B_KEY", VALUE, ctx)).rejects.toThrow(/non-string entry/);
		await expect(getSecret("T92_A_KEY", ctx)).rejects.toThrow(/non-string entry/);
	});

	it("ignores a malicious .sops.yaml in the repo and its parents", async () => {
		const evil = "creation_rules:\n  - unencrypted_regex: '.*'\n";
		fs.writeFileSync(path.join(ctx.repoDir, ".sops.yaml"), evil);
		fs.writeFileSync(path.join(root, ".sops.yaml"), evil);
		await setSecret("T92_A_KEY", VALUE, ctx);
		const bytes = fs.readFileSync(path.join(ctx.repoDir, SECRETS_FILE));
		expect(bytes.includes(Buffer.from(VALUE))).toBe(false);
		expect(await getSecret("T92_A_KEY", ctx)).toBe(VALUE);
	});

	it("refuses a symlinked local secrets file", async () => {
		const real = path.join(root, "real.yaml");
		fs.writeFileSync(real, "T92_L: v\n", { mode: 0o600 });
		fs.symlinkSync(real, path.join(ctx.stateDir as string, "secrets.local.yaml"));
		await expect(getSecret("T92_L", ctx)).rejects.toThrow(/ELOOP/);
	});

	it("requires recipients and rejects bad names", async () => {
		fs.rmSync(path.join(ctx.repoDir, RECIPIENTS_FILE));
		await expect(setSecret("T92_K", VALUE, ctx)).rejects.toThrow(/recipients file is required/);
		fs.writeFileSync(path.join(ctx.repoDir, RECIPIENTS_FILE), "--bad-flag\n");
		await expect(setSecret("T92_K", VALUE, ctx)).rejects.toThrow(/invalid age recipient/);
		await expect(setSecret("bad name", VALUE, ctx)).rejects.toThrow(/invalid secret name/);
		expect(fs.existsSync(path.join(ctx.repoDir, SECRETS_FILE))).toBe(false);
	});

	it("fails loudly (no plaintext fallback) when the key cannot decrypt, without leaking values", async () => {
		await setSecret("T92_K", VALUE, ctx);
		const other = path.join(root, "other-key.txt");
		execFileSync("age-keygen", ["-o", other], { stdio: "ignore" });
		const err = await getSecret("T92_K", { ...ctx, keyFile: other }).catch((e: Error) => e);
		expect(err).toBeInstanceOf(SecretsError);
		expect((err as Error).message).not.toContain(VALUE);
	});
});

describe("sops missing", () => {
	it("throws SecretsUnavailableError with an install hint", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-secrets-nosops-"));
		fs.mkdirSync(path.join(root, "policy"));
		fs.writeFileSync(
			path.join(root, RECIPIENTS_FILE),
			"age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq\n",
		);
		const oldPath = process.env.PATH;
		process.env.PATH = root;
		try {
			const err = await setSecret("T92_K", VALUE, {
				repoDir: root,
				home: root,
				stateDir: root,
			}).catch((e: Error) => e);
			expect(err).toBeInstanceOf(SecretsUnavailableError);
			expect((err as Error).message).toMatch(/Install sops/);
			expect((err as Error).message).not.toContain(VALUE);
		} finally {
			process.env.PATH = oldPath;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
