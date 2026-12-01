import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type EnvId = "claude" | "codex" | "opencode" | "pi";

/** Config dir of each harness, relative to the fixture HOME. */
const ENV_DIRS: Record<EnvId, string> = {
	claude: ".claude",
	codex: ".codex",
	opencode: path.join(".config", "opencode"),
	pi: path.join(".pi", "agent"),
};

export interface SyncFixture {
	/** Temp HOME containing the requested per-env config dirs. */
	home: string;
	/** Bare git remote. */
	remoteDir: string;
	/** Clone of the remote with one initial commit on `main`. */
	repoDir: string;
	/** Removes the whole fixture root; safe to call more than once. */
	cleanup(): Promise<void>;
}

/** Throws unless `target` is strictly inside os.tmpdir(). */
export function assertInsideTmp(target: string): void {
	const tmp = path.resolve(os.tmpdir());
	const rel = path.relative(tmp, path.resolve(target));
	if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new Error(`Refusing fixture path outside os.tmpdir(): ${target}`);
	}
}

async function git(cwd: string, ...args: string[]): Promise<void> {
	await execFileAsync("git", args, { cwd });
}

export async function createSyncFixture(opts: { envs?: EnvId[] } = {}): Promise<SyncFixture> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-fixture-"));
	const cleanup = async (): Promise<void> => {
		assertInsideTmp(root);
		await fs.rm(root, { recursive: true, force: true });
	};
	try {
		assertInsideTmp(root);
		const home = path.join(root, "home");
		const remoteDir = path.join(root, "remote.git");
		const repoDir = path.join(root, "repo");
		for (const env of opts.envs ?? []) {
			const dir = path.join(home, ENV_DIRS[env]);
			assertInsideTmp(dir);
			await fs.mkdir(dir, { recursive: true });
		}
		await fs.mkdir(home, { recursive: true });
		await git(root, "init", "--bare", "--initial-branch=main", remoteDir);
		await git(root, "clone", remoteDir, repoDir);
		await git(repoDir, "checkout", "-B", "main");
		await fs.writeFile(path.join(repoDir, "README.md"), "# sync fixture\n");
		await git(repoDir, "add", "README.md");
		await git(repoDir, "commit", "-m", "initial commit");
		await git(repoDir, "push", "-u", "origin", "main");
		return { home, remoteDir, repoDir, cleanup };
	} catch (error) {
		await cleanup();
		throw error;
	}
}
