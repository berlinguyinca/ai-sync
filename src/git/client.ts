import { type SimpleGit, simpleGit } from "simple-git";

/**
 * Ambient git environment variables ai-sync deliberately honours.
 *
 * simple-git 4.x strips every `GIT_*` variable from the child environment unless it
 * is named here (hardening against GHSA-hffm-xvc3-vprc and related advisories).
 * These come from the user's own shell, never from repo or network content, and are
 * needed for identity, ssh transport and hermetic configuration to keep working.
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
	"GIT_ASKPASS",
	"GIT_TERMINAL_PROMPT",
];

/** Creates a simple-git client rooted at `baseDir` with the ambient env allowlist applied. */
export function gitClient(baseDir?: string): SimpleGit {
	return simpleGit({
		...(baseDir === undefined ? {} : { baseDir }),
		allowEnvironment: ALLOWED_GIT_ENV,
	});
}
