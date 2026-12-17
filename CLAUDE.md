# ai-sync

Git-backed sync tool for AI tool configurations (Claude Code, OpenCode) across machines.

## Commands

```bash
npm run build          # Build with tsup → dist/
npm test               # Run Vitest tests
npm run test:coverage  # Tests with coverage (excludes tests/perf)
npm run test:perf      # Serial scaling/timing suite (tests/perf)
npm run gate           # REQUIRED before merge: lint, audit, typecheck, build, test:coverage, test:perf
npm run lint           # Biome lint
npm run audit          # npm audit --omit=dev --audit-level=high (part of gate)
npm run format         # Biome format
npm run typecheck      # tsc --noEmit
```

### CLI surface

```bash
ai-sync init | push | pull [--auto-apply] | status [--verbose] [--summarize]
ai-sync verify [--env <id>] [--json] [--fix-backups]   # read-only config load check; docs/verify.md
ai-sync bootstrap <repo-url> | update | install-skills | env | migrate
ai-sync policy import | diff [--harness <id>] [--json]   # cross-harness rules; diff exits 1 on difference
ai-sync resolve list | diff <path> | accept <path|--all> | reject <path|--all>
```

AI-assisted merge is configured via `tools/merge-config.json` in the sync repo
(see `docs/merge-config.md`). It is enabled by default; set `"enabled": false`
to opt out.

## Architecture

- `src/cli/` — Commander.js CLI entry point and commands
- `src/core/` — Sync engine, manifest (allowlist), path rewriter, backups, environments
- `src/core/merge/` — AI-assisted 3-way merge (config, adapters, strategies, staging, orchestrator)
- `src/git/` — Git wrapper (simple-git)
- `src/platform/` — Cross-platform path resolution
- `tests/` — Mirrors src/ structure, uses Vitest + memfs
- `skills/` — Slash command definitions (`.claude.md` / `.opencode.md`)
- `tools/merge-config.json` (in the sync repo, not this repo) — AI-merge config; schema in `src/core/merge/config.ts`
- `tools/sync-config.json` (in the sync repo) — sync options (`plugins`, `verify`, `exclude`); schema in `src/core/sync-config.ts`; allowlists must use `makeAllowlistFn(env, syncConfig)` / `makeDefaultAllowlistFn(syncConfig)`, never `env.getPluginSyncPatterns()` directly (see `docs/sync-config.md`)

## Conventions

- ESM only (`"type": "module"`), Node.js 22+, TypeScript strict mode
- Node built-ins use `node:` prefix: `import * as fs from "node:fs"`
- Biome for formatting/linting: tabs, 100 char line width
- Commands export `registerXCommand(program)` + `handleX(options)` pattern
- Async/await throughout; errors caught in handlers with `process.exitCode = 1`
- Terminal output via picocolors (green=success, red=error, yellow=warn, cyan=info)
- Tests use `describe`/`it`/`expect` with memfs for filesystem mocking
- Git operations use explicit file paths, never `git add .`
- Allowlist-based sync: only files in `DEFAULT_SYNC_TARGETS` / `PLUGIN_SYNC_PATTERNS` are synced
- Path rewriting: absolute paths ↔ `{{HOME}}` tokens for cross-platform portability

## Workflow

- Always use autospec for multi-step feature work: `/autospec-define` to brainstorm and decompose into linked GitHub issues, then `/autospec-run` for autonomous implementation with auto-merge.
- For an existing tracked design spec, use `/autospec-split` then `/autospec-run`.
- Single-task or bug-fix work that doesn't warrant a full spec can use `/turboplan` or `/implement` directly.

## Gate

The required gate is `npm run gate` (includes `audit` and `test:perf`). This repo has no CI, so run it yourself before merging; nothing enforces it externally.

## Testing safety

Never weaken `tests/setup/hermetic-env.ts`: it keeps tests away from the real HOME (`~/.claude`, `~/.pi`, ...) and machine git config. See AGENTS.md "Testing safety". Prefer `HOME=$(mktemp -d) npx vitest run`.
