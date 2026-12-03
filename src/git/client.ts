import { type SimpleGit, simpleGit } from "simple-git";

/**
 * Ambient git environment variables ai-sync deliberately honours.
 *
 * simple-git 4.x strips every `GIT_*` variable (plus SSH_ASKPASS, EDITOR, VISUAL, PAGER
 * and PREFIX) from the child environment unless it is named here (hardening against
 * GHSA-hffm-xvc3-vprc and related advisories).
 * These come from the user's own shell, never from repo or network content, and are
 * needed for identity, ssh transport, TLS trust and hermetic configuration to keep working.
 *
 * SECURITY: values here must come only from the user's own process environment. Nothing
 * derived from repo or network content may ever be forwarded through `.env()`, because
 * listed variables also bypass simple-git's unsafe-variable checks.
 *
 * Deliberately NOT listed (dropped on upgrade to 4.x): GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n /
 * GIT_CONFIG_VALUE_n, GIT_EXEC_PATH, GIT_TRACE*, GIT_DIR, GIT_WORK_TREE.
 */
export const ALLOWED_GIT_ENV: readonly string[] = [
	"GIT_AUTHOR_NAME",
	"GIT_AUTHOR_EMAIL",
	"GIT_AUTHOR_DATE",
	"GIT_COMMITTER_NAME",
	"GIT_COMMITTER_EMAIL",
	"GIT_COMMITTER_DATE",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_NOSYSTEM",
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"GIT_SSL_CAINFO",
	"GIT_SSL_CAPATH",
	"GIT_ASKPASS",
	"GIT_TERMINAL_PROMPT",
	"SSH_ASKPASS",
];

/** Creates a simple-git client rooted at `baseDir` with the ambient env allowlist applied. */
export function gitClient(baseDir?: string): SimpleGit {
	return simpleGit({
		...(baseDir === undefined ? {} : { baseDir }),
		allowEnvironment: ALLOWED_GIT_ENV,
	});
}

/**
 * Returns a copy of `env` with every GIT_* variable outside {@link ALLOWED_GIT_ENV} removed,
 * for raw child-process git calls that bypass simple-git's own filtering.
 */
export function sanitizedGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(env).filter(([k]) => !k.startsWith("GIT_") || ALLOWED_GIT_ENV.includes(k)),
	);
}
