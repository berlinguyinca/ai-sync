/**
 * Default sync targets: the allowlist of files and directories to sync from ~/.claude.
 *
 * Files are matched exactly. Directories (ending with /) match any file nested underneath.
 */
export const DEFAULT_SYNC_TARGETS: readonly string[] = [
	"settings.json",
	"CLAUDE.md",
	"agents/",
	"commands/",
	"hooks/",
	"get-shit-done/",
	"package.json",
	"gsd-file-manifest.json",
	"skills/",
	"rules/",
	"keybindings.json",
] as const;

/**
 * Plugin-specific paths to include in sync.
 * These are checked in addition to DEFAULT_SYNC_TARGETS.
 */
export const PLUGIN_SYNC_PATTERNS: readonly string[] = [
	"plugins/blocklist.json",
	"plugins/known_marketplaces.json",
	"plugins/marketplaces/",
	"plugins/installed_plugins.json",
	"plugins/cache/",
	"plugins/data/",
] as const;

/**
 * Plugin-specific paths to explicitly exclude from sync.
 * These take priority over PLUGIN_SYNC_PATTERNS.
 */
export const PLUGIN_IGNORE_PATTERNS: readonly string[] = [
	"plugins/install-counts-cache.json",
] as const;

/**
 * Ignore patterns applied for every environment and every code path, on top of
 * any env or user ignore list. The sync repo holds config, not dependency trees:
 * `node_modules` is matched at any depth (see matchesIgnorePattern).
 */
export const GLOBAL_IGNORE_PATTERNS: readonly string[] = ["node_modules"] as const;

/**
 * Repo-level sync targets that live outside any environment subdirectory.
 * These paths are relative to the sync repo root, not to any env subdirectory.
 */
export const REPO_LEVEL_SYNC_TARGETS: readonly string[] = [
	"shared/", // All shared fragments
	"tools/", // Tool manifest directory
] as const;

/**
 * Checks whether a repo-root-relative path is in the repo-level sync targets.
 * Used for paths like "shared/standards/tdd.md" and "tools/manifest.json".
 */
export function isRepoLevelPathAllowed(relativePath: string): boolean {
	for (const target of REPO_LEVEL_SYNC_TARGETS) {
		if (target.endsWith("/") && relativePath.startsWith(target)) return true;
		if (relativePath === target) return true;
	}
	return false;
}

const globCache = new Map<string, RegExp>();

function globToRegExp(glob: string): RegExp {
	let re = globCache.get(glob);
	if (!re) {
		const escaped = glob.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, "[^/]*");
		re = new RegExp(`^${escaped}$`, "i");
		globCache.set(glob, re);
	}
	return re;
}

/**
 * Matches a relative path against one ignore pattern (case-insensitive).
 *
 * - Pattern starting with "/" (e.g. "/git/", "/x.json"): anchored at the config root;
 *   the rest of the pattern is matched from the root only, never at depth.
 * - Pattern ending in "/" with no other "/" (e.g. "logs/", "orch-*\/"): matches a
 *   directory segment at any depth, and everything under it.
 * - Pattern ending in "/" with an inner "/" (e.g. "plugins/cache/"): anchored at the
 *   config root; matches the directory and everything under it.
 * - Pattern containing a "/" elsewhere (e.g. "plugins/x.json"): anchored at the config root.
 * - Pattern without "/" (e.g. "auth.json", "*.bak*"): matched against every path
 *   segment, so a file or a directory of that name (and everything below it) is
 *   excluded at any depth.
 *
 * "*" matches within a single path segment.
 */
function matchesIgnorePattern(relativePath: string, rawPattern: string): boolean {
	const parts = relativePath.split("/");
	const anchored = rawPattern.startsWith("/");
	const pattern = anchored ? rawPattern.slice(1) : rawPattern;
	if (pattern.endsWith("/")) {
		const dir = pattern.slice(0, -1);
		const dirRe = globToRegExp(dir);
		if (!anchored && !dir.includes("/")) {
			// Any directory segment (not the final file name) may match.
			return parts.slice(0, -1).some((segment) => dirRe.test(segment));
		}
		const segments = dir.split("/").length;
		return parts.length > segments && dirRe.test(parts.slice(0, segments).join("/"));
	}
	if (anchored || pattern.includes("/")) {
		return globToRegExp(pattern).test(relativePath);
	}
	const re = globToRegExp(pattern);
	return parts.some((segment) => re.test(segment));
}

/**
 * Checks whether a relative path matches any of the ignore patterns.
 * Unlike isPathAllowed, this ignores the allowlist: it only answers "is this excluded?".
 * GLOBAL_IGNORE_PATTERNS always apply, whatever list is passed.
 */
export function isPathIgnored(relativePath: string, ignorePatterns: readonly string[]): boolean {
	return (
		GLOBAL_IGNORE_PATTERNS.some((pattern) => matchesIgnorePattern(relativePath, pattern)) ||
		ignorePatterns.some((pattern) => matchesIgnorePattern(relativePath, pattern))
	);
}

/** True when an ignore pattern excludes everything below `relativeDir`, at any depth. */
function isTreeIgnored(relativeDir: string, pattern: string): boolean {
	// Directory patterns cover the whole tree; probe with a file directly inside it.
	if (pattern.endsWith("/")) return matchesIgnorePattern(`${relativeDir}/x`, pattern);
	// A pattern without "/" matches any segment. Other patterns name one path, not its children.
	return !pattern.includes("/") && matchesIgnorePattern(relativeDir, pattern);
}

/**
 * Checks whether a directory can hold any path that `isPathAllowed` accepts for the same lists,
 * so scans can skip the rest (a tool's sessions, caches and logs can be huge).
 */
export function canHoldAllowedPaths(
	relativeDir: string,
	syncTargets: readonly string[] = DEFAULT_SYNC_TARGETS,
	pluginPatterns: readonly string[] = PLUGIN_SYNC_PATTERNS,
	ignorePatterns: readonly string[] = PLUGIN_IGNORE_PATTERNS,
): boolean {
	const dir = `${relativeDir}/`;
	const reachable = (target: string): boolean =>
		target.startsWith(dir) || (target.endsWith("/") && dir.startsWith(target));
	if (!syncTargets.some(reachable) && !pluginPatterns.some(reachable)) return false;
	return ![...GLOBAL_IGNORE_PATTERNS, ...ignorePatterns].some((p) => isTreeIgnored(relativeDir, p));
}

/**
 * Checks whether a relative path is allowed by the sync manifest.
 *
 * Allowlist behavior: only known paths are included, everything else is rejected.
 * Ignore patterns take priority over sync patterns. Ignore patterns are globs
 * ("*" within one segment), matched case-insensitively and segment-wise (see
 * matchesIgnorePattern; a leading "/" anchors at the config root). This is a
 * behaviour change for custom callers that previously passed plain prefixes/names.
 *
 * Accepts optional custom lists for environment-specific allowlists.
 * Falls back to the defaults (Claude Code targets) when not provided.
 */
export function isPathAllowed(
	relativePath: string,
	syncTargets?: readonly string[],
	pluginPatterns?: readonly string[],
	ignorePatterns?: readonly string[],
): boolean {
	const targets = syncTargets ?? DEFAULT_SYNC_TARGETS;
	const plugins = pluginPatterns ?? PLUGIN_SYNC_PATTERNS;
	const ignores = ignorePatterns ?? PLUGIN_IGNORE_PATTERNS;

	// Check ignore patterns first (these always win)
	if (isPathIgnored(relativePath, ignores)) {
		return false;
	}

	// Check sync targets
	for (const target of targets) {
		if (target.endsWith("/")) {
			// Directory target: match any file nested under it
			if (relativePath.startsWith(target)) {
				return true;
			}
		} else {
			// File target: exact match
			if (relativePath === target) {
				return true;
			}
		}
	}

	// Check plugin sync patterns
	for (const pattern of plugins) {
		if (pattern.endsWith("/")) {
			// Directory pattern: match any file nested under it
			if (relativePath.startsWith(pattern)) {
				return true;
			}
		} else {
			// File pattern: exact match
			if (relativePath === pattern) {
				return true;
			}
		}
	}

	// Allowlist behavior: reject anything not explicitly matched
	return false;
}
