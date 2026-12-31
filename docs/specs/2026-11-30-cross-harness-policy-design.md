# Cross-harness policy and always-in-sync machines — design

Date: 2026-11-30. Status: draft for review.

## Intent

One person runs four agent harnesses — Claude Code, Codex, OpenCode and Pi — on
several machines (this MacBook, mac-studio, bender, beast, …), many sessions
running 24/7 unattended. Today each harness carries its own copy of the rules,
its own permission model, its own MCP servers, skills and hooks, and ai-sync
only mirrors each harness between machines (and on this Mac only Claude is
enabled). The copies have drifted: Claude double-loads ~850 tokens of rules,
the UC Davis HPC and HerdR rules reach Claude only, Pi lost its HPC block,
Claude blocks commands Codex runs freely, MCP servers and skills differ per
harness, and ~181 local files were never pushed.

The goal: **one canonical source, every harness generated from it, every
machine converged on it automatically, and no harness ever interrupting an
unattended session.**

## Goals

1. A canonical *policy source* inside the ai-sync sync repo covering: rules
   (instruction text), permissions, MCP servers, skills, hooks.
2. Per-harness generators that render the policy into each harness's native
   files: Claude, Codex, OpenCode, Pi.
3. A check that reports — and an apply that fixes — any difference between
   what is on disk and what the policy generates, per harness, per machine.
4. Every machine with ai-sync installed syncs every harness installed on it.
   Local changes push automatically; pushes from any machine reach every other
   machine within minutes, without a human.
5. ai-sync itself becomes robust enough to run unattended every few minutes on
   every machine (see "Stability").

## Non-goals

- Antigravity (exists in `environment.ts`) — leave it on the current mirror
  model; do not generate policy for it.
- claude.ai cloud connectors (Gmail, Drive, Slides, …) — account-managed, not
  file config.
- Model/provider configuration (Codex model choice, Pi `models.json`, OpenCode
  providers) — per-harness by nature, stays on the mirror model.

## Anti-goals (failure even if it "works")

- **An interruption.** Any permission prompt, "ask" rule or approval dialog in
  any harness introduced or left in place by this work.
- **Losing a rule.** A hand edit or an installer's addition to a generated file
  silently overwritten.
- **A secret in git.** Any token/API key committed to the sync repo.
- **A harness broken by its own generated config** (unparseable settings.json /
  config.toml / opencode.json). Generated output must be validated before it is
  written, and the previous file kept.
- **Silent partial failure.** A sync that half-applied and reports success.

## Decisions (made by the user)

- **Source location:** `~/.agent-rules` (github berlinguyinca/agent-rules) is
  folded into the ai-sync sync repo. After migration the agent-rules repo is
  archived; its `install.sh` symlinks are replaced by ai-sync generation.
- **Permission direction: loosen.** If any harness allows something today, all
  harnesses allow it. No "ask" anywhere. Codex's current posture
  (`approval_policy = "never"`, `sandbox_mode = "danger-full-access"`) is the
  target posture for all four.
- **Hard-deny floor:** a tiny list blocked in every harness, failing silently
  with an error the agent can route around (never a prompt). Proposed list
  (user may strike items when reviewing this document):
  - `rm -rf` of `/`, `~`, `$HOME`
  - `git push --force` / `-f` / `--force-with-lease` to `main` or `master`
  - over ssh: `zfs destroy`, `sudo rm`
- **Scope:** rules, permissions, MCP servers, skills and hooks are all made
  identical across harnesses. This is the original purpose of the tool.
- **Machines:** every machine where ai-sync runs, every harness installed
  there. A harness whose config dir is absent on a machine is skipped there.
- **Propagation:** automatic push of local changes; a background job on every
  machine checks for remote changes and applies them. The user explicitly
  approved a login-time background service for this (launchd on macOS, a
  systemd user timer on Linux).

## Calls made by the designer (reviewable)

- Check interval 5 minutes, configurable. The check is `git ls-remote`
  against the stored HEAD — no fetch unless it changed.
- Behaviour rules stay as text, not enforcement: "never commit to main",
  "never force-push someone else's branch", "use `herdr-eng cleanup` instead of
  raw `rm -rf`". The AGENTS.md line "if a command is denied, stop and ask" is
  reworded to "if a command is blocked, find another way or report it at the
  end of the task".
- Hand edits to generated files are never lost: they are absorbed back into
  the policy source (see "Ingest").
- All four harnesses are enabled automatically on a machine where their config
  dir exists (today `.environments.json` is `["claude"]`).
  *Superseded 2026-12-31:* syncing is opt-in per tool (`ai-sync env enable`), because enabling
  publishes its config. Local policy rendering still covers every installed harness.

- **Floor vs no-prompt:** both are required. Where a harness's native deny
  is skipped in its no-prompt mode, the floor is enforced through that
  harness's tool-call hook/extension instead (Claude `PreToolUse` hook, Codex
  execpolicy `forbidden` or a hook, OpenCode plugin, Pi extension). If a
  harness can do neither, the check reports it as a failure. The floor always
  beats the union allow list.
- **Claude posture:** classifier blocks count as interruptions. Claude runs in
  its non-prompting, non-classifying mode (`bypassPermissions`) with the floor
  enforced by deny rules plus a `PreToolUse` hook. The autoMode prose is kept
  only as documentation of intent.
- **Lossy mappings:** an allow pattern that cannot be expressed in a harness is
  reported `unsupported`. Under the all-allow posture the allow list is mostly
  documentation; the floor is what must map exactly.
- **`unsupported` is clean:** `policy diff` exits 0 when the only differences
  are `unsupported` items; they are listed, not failed. Hooks that call local
  services (e.g. HTTP 127.0.0.1:7878) are gated per machine via
  `machines/<hostname>.yaml`.
- **Ingest identity:** every policy item has a stable id and provenance.
  Deleting an item writes a tombstone, so an installer re-appending the same
  block is ignored rather than resurrected. A machine may only delete or alter
  items if its policy is at the current remote HEAD; a lagging machine pulls
  first, then ingests.
- **First enable of Codex/OpenCode/Pi on a machine** migrates their mirrored
  files into the repo (secret-scanned). The 181 never-pushed Claude files on
  this Mac are pushed after the secret scan.
- **Auto-update:** no release pipeline. The updater moves to a newer main
  commit only after build + tests pass in a staging dir, then swaps it in
  atomically; on failure it stays on the current version. The daemon may run
  it.
- **Windows:** not a target for the new features; existing Windows behaviour
  must not regress.

## The policy source

Lives in the sync repo under `policy/`. Proposed shape (builder may refine the
file formats; the *concepts* are fixed):

```
policy/
  rules/                 # instruction text, one fragment per topic
    10-workflow.md       # frontmatter: harnesses: [all] | [claude, pi]; os: [darwin, linux]
    50-ucd-hpc.md
    60-herdr-open.md
    90-claude-delegation.md   # harnesses: [claude]
  permissions.yaml       # allow list (union), deny floor, autonomy posture
  mcp.yaml               # servers: command/args/url, env by NAME only
  skills.yaml            # which skill sources are installed for which harnesses
  hooks.yaml             # abstract hooks: event + command + matcher
  machines/<hostname>.yaml   # per-machine overrides/variables (paths, OS quirks)
```

- **Rules** render to `AGENTS.md` (Codex, OpenCode, Pi) and to `CLAUDE.md`
  (Claude). Harness-agnostic fragments go to all; harness-tagged fragments only
  to that harness. Variables (`{{HOME}}`, per-machine values) are substituted at
  render time — this fixes the HerdR block's hard-coded `/home/wohlgemuth/`.
  No rule text may appear twice in one harness's loaded context (this kills the
  current CLAUDE.md duplication).
- **Permissions** — one model, mapped per harness:

  | Policy | Claude `settings.json` | Codex | OpenCode `opencode.json` | Pi |
  |---|---|---|---|---|
  | posture: no prompts | mode that never prompts | `approval_policy="never"`, `sandbox_mode="danger-full-access"` | `permission` all `allow` | default (no gate) |
  | allow list | `permissions.allow` | execpolicy `allow` rules | `permission.bash` patterns | n/a |
  | deny floor | `permissions.deny` | execpolicy `forbidden` rules | `permission.bash` `deny` | deny-gate extension (`tool_call` block) |

  The initial allow list is the **union** of what every harness allows today.
  Codex connector `approve` settings (the one prompt Codex still has) are
  removed. Claude's auto-mode classifier stays but its prose is tuned so it
  no longer blocks anything the union allows. Stale one-off entries (Codex
  `default.rules` lines such as `kill 34782`, single-file script runs) are not
  imported into the union; a harness's own over-broad trust lists (e.g. Codex
  `trust_level="trusted"` on 60 project paths) collapse to the single posture.
  The builder must verify, per harness, that the deny floor actually holds in
  the no-prompt posture (e.g. that Claude deny rules still apply in its
  non-prompting mode) and that a denied command returns an error, not a prompt.
- **MCP servers:** the union of servers across harnesses, rendered into each
  harness's MCP config. A server that cannot run in a harness (transport it
  doesn't support) is reported as `unsupported` by the check, never silently
  dropped. Secret values are referenced by name (see "Secrets").
  - **Import:** `importMcp(home)` reads `~/.claude.json` `mcpServers`,
    Codex `[mcp_servers.*]`, OpenCode `mcp` and Pi `~/.pi/agent/mcp.json`.
    Servers with the same transport and command/args or URL collapse into one
    (env names unioned); the same name with a different definition is a
    `conflict` and the first one wins. Inline env, header, URL-credential and
    secret-looking CLI-arg values are never stored: they are listed in
    `inlineSecrets` (server, key, source file) and secret CLI args become a
    `${MCP_<SERVER>_<KEY>}` placeholder with that name added to `env`. Variable
    references in args, URL or command (`${V}`, `$V`, `%V%`, `{env:V}`) are
    recorded as env names only. Env keys, header names and `env_vars` entries
    must be safe identifiers (env names `^[A-Z][A-Z0-9_]*$`); others are
    rejected and reported as `ENTRY<n>`/`HEADER<n>`. Headers
    and other fields with no abstract equivalent are listed in `unmapped`.
    Scrubbing is heuristic: values after short flags (e.g. `-p secret`) are
    not detected, argv-style JSON array args (`["--api-key","value"]`, where
    the flag and its value are separate elements) are not scrubbed, a plain arg
    that is not behind a credential flag and has no known token shape (e.g.
    `Tr0ub4dor$Horse`) is kept verbatim, and flags that are credentials but
    whose name lacks a known term (key, token, secret, passw/pwd/pw, pat, auth,
    bearer, dsn, connection-string, ...) are not detected. Benign flags that
    contain such a term (`--max-tokens`, `--author`) are scrubbed anyway (fail
    closed). Quoted payloads (`sh -c '...'`, any `--flag '...'`) are scrubbed
    recursively. Known limits: attached short flags (`-pSECRET`),
    `curl -u user:pass`, plain base64 containing `+/=`, URL path parameters
    (`;jsessionid=...`), and a value that follows a credential flag but itself
    starts with `--<letter>` (`--password --Hunter2`) are not detected. PowerShell
    `$env:X=` assignments, credential flags whose name is not in the sensitive
    list (`--session`, `--sas`), a secret-looking server id (kept in
    `servers[].id`), and an upper-case Codex `env_vars` entry that is really a
    value (treated as an env name) are also not detected. Repeated
    credential flags get `_2`, `_3` suffixed placeholders. An env entry that
    only references another variable (`API_KEY: ${OTHER}`) is listed in
    `unmapped`. Env references are read from scrubbed text only. Also
    scrubbed (fail closed): quoted flag names (`'--token' 'x'`, `--token"x"`),
    ANSI-C values (`--api-key=$'x'`), Windows switches `/password:x` and
    `/password=x`, a literal glued to a reference (`${A}<token-like text>`; whitespace-free values only),
    a value after a credential flag whose reference name is not an upper-case
    env name (`--token $HOME_secret`). The upper-case env-name rule (`safeRef`)
    applies to credential flags, sensitive JSON keys and sensitive header
    values alike. Deliberate fail-closed over-scrub: a lower- or mixed-case
    reference under a sensitive key, flag or header (`--token $Path`,
    `--token=$api_key`, `Bearer ${my_token}`, `{"password":"${low}"}`) is
    replaced with a placeholder and reported as an inline secret, and an
    unquoted nested JSON span under a sensitive key in free text
    (`--cfg {"auth":{"p":"${API_TOKEN}"}}`) is replaced whole even when it
    holds only a reference (the whole balanced `{...}`/`[...]` span is
    replaced; an unbalanced span is replaced to the end of the text, which
    over-scrubs but fails closed). Matching starts only at the beginning of a
    backslash run (any length), so scrub time stays linear. Remaining known
    limits: Windows `/password x` (space-separated), a `}`/`]` inside a string
    value of such unquoted nested JSON ends the replaced span early, and a flag
    name split by quotes (`--tok'en' x`), `--token= value` (space after `=`), `{"token":${HOME_x}}` in free text (a `${` value is skipped
    by the JSON scan), a Windows switch value starting with `/`
    (`/token:/x`, exempt as a Unix path), a reference-plus-literal value under a
    sensitive JSON key in free text (`"password":${A}literal`), and a URL glued to
    a preceding digit or letter (`2https://user:pw@host`, not matched as a URL). Name collisions are checked before de-duplication:
    the first definition seen under a server name (even one merged into a
    differently named server) is compared with every later definition of that
    name, and a different one is reported in `conflicts` and dropped. Deferred
    (not yet handled): env handling of `under()` with an injected home, the
    `strings2` helper rename, OpenCode JSONC parsing and `projects.*.mcpServers`
    import. Review
    `policy/import-report.json` and `mcp.yaml` before committing.
- **Skills:** one physical copy per machine, exposed to every harness. Today
  autospec is copied three times, OpenCode gets it as `agent/*.md` copies, and
  ucd-hpc is missing from OpenCode. The builder picks the exposure mechanism
  per harness (native shared dir such as `~/.agents/skills`, symlink, or copy)
  and must prove each harness actually loads the skill. Pi's
  `followExternalSymlinks=false` must be accounted for.
- **Hooks:** abstract events (`session_start`, `pre_tool`, `post_tool`,
  `stop`, …) with a command and matcher, rendered to Claude `settings.json`
  hooks, Codex `hooks.json`, OpenCode plugins, Pi extensions. Where a harness
  has no equivalent event the check reports `unsupported` for that hook.
  Hooks that exist today in one harness only (Claude's budi, herdr-eng
  memory/handoff, PreToolUse workflow gate, screenwright trigger, HTTP hooks to
  127.0.0.1:7878) are imported and rendered everywhere they can be.
  - **Gating:** a hook in `hooks.yaml` may carry `requires: [service:<name>]`;
    `machines/<hostname>.yaml` lists what that machine offers under
    `provides: [service:<name>]`. A capability is `<kind>:<name>` (e.g.
    `service:herdr-7878`). `hooksFor(policy, machine)` keeps a hook only if
    every `requires` entry is in `provides` (no machine file provides nothing),
    and `machines/<host>.yaml` `hooks: {<id>: false}` disables one explicitly.
  - **Import:** `importHooks(home)` maps Claude `SessionStart`, `PreToolUse`,
    `PostToolUse`, `Stop`, `UserPromptSubmit` to the abstract events, rewrites
    the home directory to `{{HOME}}`, and infers `requires` from loopback calls
    (`127.0.0.1`, `localhost`, `[::1]`, `0.0.0.0` with a port): port 7878 is
    `service:herdr-7878`, any other port `service:loopback-<port>`. HTTP hooks
    become a `curl` command with the quoted URL; headers, `allowedEnvVars` and
    `timeout` are not mapped and are reported. ai-sync's own deny-floor hook
    (marked `_aiSync`, or `ai-sync hook ...`) is owned by permissions and not
    imported.

### Bootstrap (first run)

`ai-sync policy import` builds the initial source from the **union** of every
harness's current config on the machine, plus `~/.agent-rules`, de-duplicated.
Run on each machine in turn; the second and later machines merge into the
existing source (union again). The import writes a report of what it merged,
what it dropped as stale, and what it could not map.

### Ingest (never lose an edit)

Other installers write into harness files (autospec, the ucd-hpc installer and
HerdR append blocks to `CLAUDE.md`; plugins add hooks to `settings.json`;
users hand-edit). When the check finds content in a generated file that the
policy did not produce, it is absorbed into the policy source (as a new rule
fragment / allow entry / hook / server, tagged with where it came from) and
pushed like any other change — then rendered to every harness. Re-appended
installer blocks must be recognised as already-ingested (stable identity, e.g.
by block marker or heading), not duplicated. A change that contradicts the
source (removes or alters a generated item) is treated as an edit to the
source, with the AI merge resolver used if two machines disagree.

### Ownership of mixed files

`settings.json`, `config.toml` and `opencode.json` also hold things outside
this policy (model, theme, env, plugin lists). The generator owns only its
keys/sections and leaves the rest untouched; those other keys keep syncing via
the existing mirror model. Every write is parse-validated and atomic
(temp file + rename), with the previous version backed up.

## Commands

- `ai-sync policy import` — bootstrap/merge current configs into the source.
  Inline MCP env secrets are only reported by name; `--move-secrets` moves them into the
  encrypted store and writes a per-harness reference (`${NAME}` Claude/Pi, `{env:NAME}`
  OpenCode). Nothing exports store values into the environment yet, so the user must export
  each referenced variable.
- `ai-sync policy diff [--harness x] [--json]` — what differs between disk and
  the rendered policy, per harness, including `unsupported` items. Exit code
  non-zero on difference. (Distinct from the existing `status` drift report,
  which compares machine vs sync repo.)
- `ai-sync policy apply` — ingest foreign content, render, write.
- `ai-sync daemon install|uninstall|status` — the background job.

## Propagation

- The background job, every 5 minutes: acquire the lock → `ls-remote`; if
  remote moved, pull → render → apply; if local harness files changed (edit or
  ingest), commit → push. Session-start pull in Claude stays as a fast path.
- Remote changes to rules reach running sessions at their next start
  (harnesses read rules at start); settings/hooks that a harness hot-reloads
  take effect immediately.
- `daemon install` writes a launchd agent (macOS) or systemd user timer
  (Linux); Windows uses Task Scheduler (ai-sync already supports Windows/WSL).
- Two machines pushing concurrently: rebase; a real conflict in `policy/`
  goes to the existing AI merge resolver; if that fails, the job leaves the
  machine on the last good state and records the conflict for `ai-sync status`
  — it never applies a half-merged policy.

## Stability (prerequisites, evidence from the 2026-11-30 audit)

1. `push --dry-run` runs `git checkout .` + `git clean -fd` in the sync repo
   (`src/core/sync-engine.ts:416-418`), destroying pending merge staging. Dry
   run must not mutate anything.
2. No locking anywhere; many panes pull at session start, plus the new
   daemon. Add a cross-process lock (established library, stale-lock
   detection).
3. `pull` is a plain git merge (`src/git/repo.ts:112`, called at
   `sync-engine.ts:658` and `:940`); a conflict throws mid-pull and leaves a
   half-merged repo. Use fetch + rebase (or fetch + compare), with a journal
   so an interrupted run recovers on the next run.
4. 17 bare `catch {}` blocks in `sync-engine.ts` (e.g. 651, where a failed
   pre-pull backup is ignored and pull continues). Every failure either is
   handled deliberately or fails the run loudly.
5. No secret scanning for claude/codex/opencode content before push.
6. Plugin `node_modules` trees are committed to the sync repo despite
   `plugins:false`; push stages everything changed.
7. Path rewriting is JSON-only (`path-rewriter.ts:50-90`) but `config.toml`
   is declared a rewrite target.
8. Auto-update does `git reset --hard origin/main` + `npm install` + build in
   the install dir (`updater.ts:117-150`) with no pinning or rollback. An
   unattended daemon on every machine makes this dangerous: update only to a
   tagged release, verify the build, roll back on failure.
9. `ai-sync verify` currently fails on two leftover `*.bak` skill dirs —
   backup dirs must never be placed where a harness scans for skills.
10. Tests: 3/937 fail from a clean copy (layout-dependent), lint fails, and
    tests use memfs plus injected fake functions. Per the owner's standards
    (no mocks/stubs/fakes; real dependencies), new tests use real temp
    directories, real git repos (local bare remotes) and, where needed, the
    real harness CLIs; existing memfs tests are migrated as touched. CI:
    lint, typecheck, tests with ≥80% coverage, build.

## Secrets

Secret values (e.g. the context7 key currently inline in `opencode.json`)
never enter git. The policy references them by name; at render time values
come from the process environment or a local, untracked, mode-600 secrets file
per machine. A pre-push scan (established scanner) blocks any commit
containing a secret.

**Decided by the user:** secret values travel **encrypted in the sync repo**
(e.g. sops + age, one age key per machine, every machine a recipient), so a
new machine gets them with the repo once its key is added. Inline secrets
found during import (e.g. the context7 key in `opencode.json`) are moved into
the encrypted store and replaced by a name reference. Losing a machine key
means re-keying; adding a machine means adding its public key as a recipient.

**Existing history:** scan the sync repo's full history and report what is
there; the user decides on rotation and/or history rewrite after seeing the
report. No rewrite happens automatically.

## Left to the builder

- Exact file formats inside `policy/`, the rendering library choices, and the
  lock / secret-scan libraries (use established ones).
- Per-harness skill exposure mechanism, as long as loading is proven.
- How `unsupported` items are presented.
- Phasing. Suggested order: (1) stability fixes, (2) policy source + import +
  rules rendering + diff, (3) permissions, (4) MCP + skills, (5) hooks,
  (6) daemon + auto-push, (7) migrate this Mac then the other machines and
  archive agent-rules.

## Success looks like

- `ai-sync policy diff` exits 0 for all four harnesses on every machine.
- Claude's loaded rules contain no duplicated text; HPC and HerdR rules appear
  in all four harnesses with correct per-machine paths.
- A rule added on beast shows up in a new Pi session on this Mac within ~5
  minutes, with no human action.
- A 24-hour unattended Claude run hits zero permission prompts; `rm -rf ~` is
  refused in all four harnesses.
- No secret in the sync repo history added after migration; `verify` passes.
