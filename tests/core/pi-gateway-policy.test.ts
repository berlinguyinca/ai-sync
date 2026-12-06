import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pullPiGatewayReports } from "../../src/cli/commands/pull.js";
import { handleVerify } from "../../src/cli/commands/verify.js";
import { PiEnvironment } from "../../src/core/environment.js";
import { withSyncLock } from "../../src/core/lock.js";
import {
	checkPiModels,
	DEFAULT_PI_GATEWAY_HOSTS,
	enforcePiGateway,
	repairPiModels,
} from "../../src/core/pi-gateway-policy.js";
import { defaultSyncConfig, loadSyncConfig } from "../../src/core/sync-config.js";
import { verifyEnvironment } from "../../src/core/verify/index.js";
import { getSyncRepoDir } from "../../src/platform/paths.js";

const SECRET = "sk-never-echo-this";

class TestPi extends PiEnvironment {
	constructor(private readonly dir: string) {
		super();
	}
	override getConfigDir(): string {
		return this.dir;
	}
}

let dir: string;
let modelsPath: string;

const models = (extra: Record<string, unknown> = {}) =>
	JSON.stringify({
		providers: {
			metabolomics: { baseUrl: "https://llm.metabolomics.us/v1", apiKey: SECRET, models: [] },
			"paiton-local": {
				baseUrl: `http://user:${SECRET}@10.1.2.3:8000/v1?key=${SECRET}`,
				apiKey: SECRET,
				models: [{ id: "x" }],
			},
			flint: { models: [] },
		},
		keep: { me: true },
		...extra,
	});

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-pi-gateway-"));
	modelsPath = path.join(dir, "models.json");
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("checkPiModels", () => {
	it("reports non-gateway providers by id and host only", async () => {
		await fs.writeFile(modelsPath, models());
		const check = await checkPiModels(modelsPath);
		expect(check).toEqual({
			status: "checked",
			providers: 3,
			violations: [
				{ providerId: "paiton-local", host: "10.1.2.3" },
				{ providerId: "flint", host: "(no valid baseUrl)" },
			],
		});
		expect(JSON.stringify(check)).not.toContain(SECRET);
	});

	it("normalises IPv6 brackets, trailing dots and case on both sides", async () => {
		await fs.writeFile(
			modelsPath,
			JSON.stringify({
				providers: {
					v6: { baseUrl: "http://[::1]:8000/v1" },
					fq: { baseUrl: "https://LLM.metabolomics.us./v1" },
				},
			}),
		);
		expect(await checkPiModels(modelsPath, ["::1", "llm.metabolomics.us"])).toMatchObject({
			violations: [],
		});
		expect(await checkPiModels(modelsPath, ["[::1]", "LLM.metabolomics.us."])).toMatchObject({
			violations: [],
		});
	});

	it("is absent, unreadable or compliant without throwing", async () => {
		expect(await checkPiModels(modelsPath)).toEqual({ status: "absent" });
		await fs.writeFile(modelsPath, "{nope");
		expect(await checkPiModels(modelsPath)).toEqual({
			status: "unreadable",
			problem: "invalid JSON",
		});
		await fs.writeFile(modelsPath, "[]");
		expect(await checkPiModels(modelsPath)).toEqual({
			status: "unreadable",
			problem: "not a JSON object",
		});
		await fs.writeFile(modelsPath, models());
		expect(await checkPiModels(modelsPath, ["*"])).toMatchObject({ violations: [] });
		expect(
			await checkPiModels(modelsPath, ["llm.metabolomics.us", "10.1.2.3", "FLINT.x"]),
		).toMatchObject({
			// 10.1.2.3 is allowed but reached over plaintext http, so it is still a violation.
			violations: [
				{ providerId: "paiton-local", host: "10.1.2.3, not https" },
				{ providerId: "flint" },
			],
		});
	});
});

describe("repairPiModels", () => {
	it("removes violating providers, keeps the rest and the mode, and backs up", async () => {
		await fs.writeFile(modelsPath, models());
		await fs.chmod(modelsPath, 0o600);
		const result = await repairPiModels(modelsPath);
		expect(result.removed.map((v) => v.providerId)).toEqual(["paiton-local", "flint"]);
		const written = JSON.parse(await fs.readFile(modelsPath, "utf-8"));
		expect(Object.keys(written.providers)).toEqual(["metabolomics"]);
		expect(written.providers.metabolomics.apiKey).toBe(SECRET);
		expect(written.keep).toEqual({ me: true });
		expect((await fs.stat(modelsPath)).mode & 0o777).toBe(0o600);
		expect(result.backupPath).toBeDefined();
		const backupPath = result.backupPath as string;
		expect((await fs.stat(backupPath)).mode & 0o777).toBe(0o600);
		expect(Object.keys(JSON.parse(await fs.readFile(backupPath, "utf-8")).providers)).toHaveLength(
			3,
		);
		expect((await fs.readdir(dir)).filter((n) => n.includes("tmp"))).toEqual([]);
	});

	it("writes nothing when compliant or absent", async () => {
		expect(await repairPiModels(modelsPath)).toEqual({ removed: [] });
		const compliant = JSON.stringify({
			providers: { metabolomics: { baseUrl: "https://llm.metabolomics.us/v1" } },
		});
		await fs.writeFile(modelsPath, compliant);
		expect(await repairPiModels(modelsPath)).toEqual({ removed: [] });
		expect(await fs.readdir(dir)).toEqual(["models.json"]);
		expect(await fs.readFile(modelsPath, "utf-8")).toBe(compliant);
	});
});

describe("enforcePiGateway", () => {
	const hosts = DEFAULT_PI_GATEWAY_HOSTS;

	it("repairs and reports, never echoing secrets", async () => {
		await fs.writeFile(modelsPath, models());
		const reports = await enforcePiGateway([new TestPi(dir)], { hosts, repair: true });
		expect(reports).toHaveLength(1);
		expect(reports[0]?.level).toBe("warn");
		expect(reports[0]?.message).toContain("paiton-local (10.1.2.3)");
		expect(reports[0]?.message).toContain("backup at");
		expect(reports[0]?.message).not.toContain(SECRET);
		expect(Object.keys(JSON.parse(await fs.readFile(modelsPath, "utf-8")).providers)).toEqual([
			"metabolomics",
		]);
		expect(await enforcePiGateway([new TestPi(dir)], { hosts, repair: true })).toEqual([]);
	});

	it("only reports when repair is off, and ignores other envs and the * opt-out", async () => {
		await fs.writeFile(modelsPath, models());
		const before = await fs.readFile(modelsPath, "utf-8");
		const reports = await enforcePiGateway([new TestPi(dir)], { hosts, repair: false });
		expect(reports[0]?.message).toContain("repair is off");
		expect(await fs.readFile(modelsPath, "utf-8")).toBe(before);
		expect(await enforcePiGateway([new TestPi(dir)], { hosts: ["*"], repair: true })).toEqual([]);
		const other = Object.assign(new TestPi(dir), { id: "codex" }) as unknown as PiEnvironment;
		expect(await enforcePiGateway([other], { hosts, repair: true })).toEqual([]);
		expect(await fs.readFile(modelsPath, "utf-8")).toBe(before);
	});

	it("warns about an unreadable file and reports a failed repair as an error", async () => {
		await fs.writeFile(modelsPath, "{nope");
		const [warn] = await enforcePiGateway([new TestPi(dir)], { hosts, repair: true });
		expect(warn?.level).toBe("warn");
		await fs.writeFile(modelsPath, models());
		await fs.chmod(dir, 0o500);
		try {
			const [err] = await enforcePiGateway([new TestPi(dir)], { hosts, repair: true });
			// Root ignores directory modes; only assert the failure shape where the OS enforces it.
			if (process.getuid?.() !== 0) expect(err?.level).toBe("error");
		} finally {
			await fs.chmod(dir, 0o700);
		}
	});
});

describe("pi verifier", () => {
	it("fails verify with PI_PROVIDER_NOT_GATEWAY for drift and passes when compliant", async () => {
		await fs.writeFile(modelsPath, models());
		const env = new TestPi(dir);
		const bad = await verifyEnvironment(env);
		expect(bad.ok).toBe(false);
		expect(bad.errors.map((e) => e.code)).toEqual([
			"PI_PROVIDER_NOT_GATEWAY",
			"PI_PROVIDER_NOT_GATEWAY",
		]);
		expect(JSON.stringify(bad)).not.toContain(SECRET);
		expect((await verifyEnvironment(env, { piGatewayHosts: ["*"] })).ok).toBe(true);
		await repairPiModels(modelsPath);
		const good = await verifyEnvironment(env);
		expect(good.ok).toBe(true);
		expect(good.checked["pi providers"]).toBe(1);
	});
});

describe("CLI wiring", () => {
	it("pull honours --env: pulling claude never touches Pi's models.json", async () => {
		await fs.writeFile(modelsPath, models());
		const before = await fs.readFile(modelsPath, "utf-8");
		const pi = new TestPi(dir);
		expect(await pullPiGatewayReports([pi], defaultSyncConfig(), "claude")).toEqual([]);
		expect(await fs.readFile(modelsPath, "utf-8")).toBe(before);
		const reports = await pullPiGatewayReports([pi], defaultSyncConfig(), "pi");
		expect(reports).toHaveLength(1);
		expect(await fs.readFile(modelsPath, "utf-8")).not.toBe(before);
	});

	it("pull repair:false comes from sync-config", async () => {
		await fs.writeFile(modelsPath, models());
		const config = { ...defaultSyncConfig(), piGatewayRepair: false };
		const [report] = await pullPiGatewayReports([new TestPi(dir)], config);
		expect(report?.message).toContain("repair is off");
	});

	it("verify reads piGatewayHosts from the sync repo's sync-config", async () => {
		await fs.writeFile(
			modelsPath,
			JSON.stringify({ providers: { lab: { baseUrl: "https://lab.example/v1" } } }),
		);
		const syncRepo = getSyncRepoDir();
		await fs.mkdir(path.join(syncRepo, "tools"), { recursive: true });
		const log: string[] = [];
		const realLog = console.log;
		console.log = (m: string) => log.push(String(m));
		try {
			process.exitCode = undefined;
			await handleVerify({ json: false }, [new TestPi(dir)]);
			expect(process.exitCode).toBe(1);
			await fs.writeFile(
				path.join(syncRepo, "tools", "sync-config.json"),
				JSON.stringify({ piGatewayHosts: ["lab.example"] }),
			);
			process.exitCode = undefined;
			await handleVerify({ json: false }, [new TestPi(dir)]);
			expect(process.exitCode).toBe(0);
		} finally {
			console.log = realLog;
			process.exitCode = undefined;
			await fs.rm(path.join(syncRepo, "tools"), { recursive: true, force: true });
		}
	});
});

describe("sync-config gateway keys", () => {
	it("defaults to the metabolomics gateway with repair on, and accepts overrides", async () => {
		const repo = path.join(dir, "repo");
		expect(await loadSyncConfig(repo)).toMatchObject({
			piGatewayHosts: ["llm.metabolomics.us"],
			piGatewayRepair: true,
		});
		await fs.mkdir(path.join(repo, "tools"), { recursive: true });
		await fs.writeFile(
			path.join(repo, "tools", "sync-config.json"),
			JSON.stringify({ piGatewayHosts: ["a.example"], piGatewayRepair: false }),
		);
		expect(await loadSyncConfig(repo)).toMatchObject({
			piGatewayHosts: ["a.example"],
			piGatewayRepair: false,
		});
	});
});

describe("repair safety", () => {
	it("refuses to replace a symlinked models.json and leaves the target untouched", async () => {
		const real = path.join(dir, "real-models.json");
		await fs.writeFile(real, models());
		await fs.symlink(real, modelsPath);
		await expect(repairPiModels(modelsPath)).rejects.toThrow(/symlink/);
		expect((await fs.lstat(modelsPath)).isSymbolicLink()).toBe(true);
		expect(await fs.readFile(real, "utf-8")).toBe(models());
		const [report] = await enforcePiGateway([new TestPi(dir)], {
			hosts: DEFAULT_PI_GATEWAY_HOSTS,
			repair: true,
		});
		expect(report?.level).toBe("error");
		expect(report?.message).toContain("symlink");
		expect(report?.message).not.toContain(SECRET);
	});

	it("keeps only the newest 5 backups across repeated repairs", async () => {
		for (let i = 0; i < 8; i++) {
			await fs.writeFile(modelsPath, models());
			await repairPiModels(modelsPath);
		}
		const backups = (await fs.readdir(dir)).filter((n) => n.startsWith("models.json.bak-"));
		expect(backups).toHaveLength(5);
	});
});

describe("verify with an invalid sync-config", () => {
	it("falls back to the default hosts instead of failing verify", async () => {
		await fs.writeFile(modelsPath, models());
		const syncRepo = getSyncRepoDir();
		await fs.mkdir(path.join(syncRepo, "tools"), { recursive: true });
		await fs.writeFile(path.join(syncRepo, "tools", "sync-config.json"), "{ not json");
		const realLog = console.log;
		const realErr = console.error;
		console.log = () => {};
		console.error = () => {};
		try {
			process.exitCode = undefined;
			await handleVerify({ json: false }, [new TestPi(dir)]);
			// Non-gateway providers still fail verify (exit 1), but sync-config itself is not an exit 2.
			expect(process.exitCode).toBe(1);
		} finally {
			console.log = realLog;
			console.error = realErr;
			process.exitCode = undefined;
			await fs.rm(path.join(syncRepo, "tools"), { recursive: true, force: true });
		}
	});
});

describe("review hardening", () => {
	it("never prunes hand-made backups and never prunes the backup it just took", async () => {
		const handmade = ["before-gateway", "z-keep", "1"].map((n) =>
			path.join(dir, `models.json.bak-${n}`),
		);
		for (const f of handmade) await fs.writeFile(f, "hand");
		await fs.writeFile(modelsPath, models());
		const result = await repairPiModels(modelsPath);
		expect(result.backupPath).toBeDefined();
		await fs.access(result.backupPath as string);
		for (const f of handmade) expect(await fs.readFile(f, "utf-8")).toBe("hand");
	});

	it("rejects piGatewayHosts entries that can never match a hostname", async () => {
		const repo = path.join(dir, "repo");
		await fs.mkdir(path.join(repo, "tools"), { recursive: true });
		for (const bad of [
			"https://llm.metabolomics.us/v1",
			"llm.metabolomics.us:443",
			"a.example/v1",
			"",
			"u@h",
			"2001:db8:0:0::1",
			"0:0:0:0:0:0:0:1",
			"10.0.0.01",
			"0x7f.0.0.1",
		]) {
			await fs.writeFile(
				path.join(repo, "tools", "sync-config.json"),
				JSON.stringify({ piGatewayHosts: [bad] }),
			);
			await expect(loadSyncConfig(repo)).rejects.toThrow();
		}
		for (const good of [
			"llm.metabolomics.us",
			"*",
			"10.0.0.1",
			"::1",
			"[::1]",
			"2001:db8::1",
			"xn--bcher-kva.example",
		]) {
			await fs.writeFile(
				path.join(repo, "tools", "sync-config.json"),
				JSON.stringify({ piGatewayHosts: [good] }),
			);
			await expect(loadSyncConfig(repo)).resolves.toBeDefined();
		}
	});

	it("treats a non-object providers value as unreadable and never rewrites the file", async () => {
		for (const bad of ['"abc"', "7", "true", "null", "[]"]) {
			const text = `{"providers": ${bad}}`;
			await fs.writeFile(modelsPath, text);
			expect(await checkPiModels(modelsPath)).toEqual({
				status: "unreadable",
				problem: "providers is not a JSON object",
			});
			await expect(repairPiModels(modelsPath)).rejects.toThrow(/providers is not a JSON object/);
			expect(await fs.readFile(modelsPath, "utf-8")).toBe(text);
			expect((await fs.readdir(dir)).filter((n) => n.includes(".bak-"))).toEqual([]);
		}
	});

	it("flags a plaintext baseUrl to an allowed host, but accepts https on any port and loopback http", async () => {
		const provider = (baseUrl: string) => ({ baseUrl, apiKey: SECRET, models: [] });
		await fs.writeFile(
			modelsPath,
			JSON.stringify({
				providers: {
					plain: provider("http://llm.metabolomics.us/v1"),
					plainPort: provider("http://llm.metabolomics.us:8080"),
					securePort: provider("https://llm.metabolomics.us:8443/v1"),
					loop: provider("http://127.0.0.1:8000/v1"),
				},
			}),
		);
		const check = await checkPiModels(modelsPath, ["llm.metabolomics.us", "127.0.0.1"]);
		expect(check).toEqual({
			status: "checked",
			providers: 4,
			violations: [
				{ providerId: "plain", host: "llm.metabolomics.us, not https" },
				{ providerId: "plainPort", host: "llm.metabolomics.us, not https" },
			],
		});
	});

	it("pull reports a busy sync lock as a warning instead of failing", async () => {
		await fs.writeFile(modelsPath, models());
		let release!: () => void;
		const held = new Promise<void>((r) => {
			release = r;
		});
		let acquired!: () => void;
		const ready = new Promise<void>((r) => {
			acquired = r;
		});
		const holder = withSyncLock(getSyncRepoDir(), async () => {
			acquired();
			await held;
		});
		await ready;
		try {
			const reports = await pullPiGatewayReports(
				[new TestPi(dir)],
				defaultSyncConfig(),
				undefined,
				200,
			);
			expect(reports).toHaveLength(1);
			expect(reports[0]?.level).toBe("warn");
			expect(reports[0]?.message).toContain("lock busy");
			// nothing was repaired while the lock was held elsewhere
			expect(await fs.readFile(modelsPath, "utf-8")).toBe(models());
		} finally {
			release();
			await holder;
		}
	});

	it("verify warns on stderr when sync-config is unreadable", async () => {
		await fs.writeFile(modelsPath, models());
		const syncRepo = getSyncRepoDir();
		await fs.mkdir(path.join(syncRepo, "tools"), { recursive: true });
		await fs.writeFile(path.join(syncRepo, "tools", "sync-config.json"), "{ not json");
		const errs: string[] = [];
		const realLog = console.log;
		const realErr = console.error;
		console.log = () => {};
		console.error = (m: string) => errs.push(String(m));
		try {
			await handleVerify({ json: false }, [new TestPi(dir)]);
			expect(errs.join("\n")).toContain("sync-config not applied");
		} finally {
			console.log = realLog;
			console.error = realErr;
			process.exitCode = undefined;
			await fs.rm(path.join(syncRepo, "tools"), { recursive: true, force: true });
		}
	});
});
