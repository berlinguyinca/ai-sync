# Cross-harness migration runbook

Operator runbook for moving this Mac, then mac-studio, bender and beast, onto
the cross-harness policy, and then archiving `berlinguyinca/agent-rules`.
Design background: `docs/specs/2026-11-30-cross-harness-policy-design.md`
(Decisions, Secrets, Phasing step 7, Success looks like).

You run every step yourself, one machine at a time, in the order below. Two
ordering rules are not negotiable:

1. The secret scan comes before any push of config.
2. Archiving agent-rules is the last step, after every machine is migrated and
   its `install.sh` symlinks are gone.

If any command is refused or denied by a permission system, stop and ask. Do
not retry a variant to get around it.

Commands below are `ai-sync` subcommands unless they start with `sops`, `age`,
`git` or `gh`. Run `ai-sync <cmd> --help` for options.

## Prerequisites

On every machine, before its section:

- `ai-sync` installed from current main, with the `policy`, `daemon`,
  `secrets` and `hook` commands (check with `ai-sync policy --help`,
  `ai-sync daemon --help` and `ai-sync secrets --help`).
- `sops` and `age` on PATH (`sops --version`, `age-keygen --version`).
- The sync repo exists at `~/.ai-sync` with a remote (this Mac: already
  initialized; other machines: step 2 bootstraps it).
- A backup you trust of `~/.claude`, `~/.codex`, `~/.config/opencode`,
  `~/.pi` and `~/.agent-rules`. `policy apply` also makes its own backups
  under the ai-sync state dir (`~/.local/state/ai-sync/backups/policy/` unless
  `$XDG_STATE_HOME` is set), but do not rely on them alone.
- No other ai-sync process running (the sync lock exits 75 when busy).

## 1. This Mac

### 1.1 Age key and recipient

Each machine has one age key; every machine is a recipient of the encrypted
secret store (`policy/secrets.enc.yaml`). The store reads its identity from
`$SOPS_AGE_KEY_FILE`, else `~/.local/state/ai-sync/age-key.txt`.

```bash
mkdir -p -m 700 ~/.local/state/ai-sync
age-keygen -o ~/.local/state/ai-sync/age-key.txt
chmod 600 ~/.local/state/ai-sync/age-key.txt
age-keygen -y ~/.local/state/ai-sync/age-key.txt    # prints the public key (age1...)
```

Write the public key (only the `age1...` line, never the private key file)
into the sync repo as the first recipient, one per line:

```bash
printf '%s\n' "<this Mac's age1... public key>" > ~/.ai-sync/policy/age-recipients.txt
```

Back up the private key outside the sync repo. Losing it means re-keying.

### 1.2 Import the existing rules

```bash
ai-sync policy import
```

This builds `policy/rules/*.md` from the existing harness rule files and
`~/.agent-rules`, and writes `policy/import-report.json`. It writes only under
`~/.ai-sync/policy/` and does not commit. Inline MCP secrets (for example the
context7 key in `opencode.json`) are only reported by name at this point.

### 1.3 Review the import report

Open `~/.ai-sync/policy/import-report.json` and read it before continuing.
Look for unparsed deny/prompt rules, unsupported items, duplicates that were
merged, and every inline secret name. Fix or note each one. Do not continue
with a report you have not read.

To move the inline MCP secrets into the encrypted store, run the import again
with the flag:

```bash
ai-sync policy import --move-secrets
```

The local config keeps a reference (`${NAME}` for Claude and Pi,
`{env:NAME}` for OpenCode). Nothing exports store values into the environment
yet, so export each referenced variable in the shell profile that launches the
harness, or that MCP server loses its credential.

### 1.4 Scan the full history, then decide

```bash
ai-sync secrets scan-history
```

Read-only. The report is written outside the repo (under
`~/.local/state/ai-sync/reports/`, mode 600) and lists file, line and rule,
never values. Review it. Rotation and any history rewrite are your decision;
ai-sync never rewrites history. Do not push until you have reviewed this and
rotated whatever needs rotating.

### 1.5 Preview, then push the never-pushed Claude files

About 181 Claude files on this Mac have never been pushed. `push` scans the
changed content for secrets before it writes, stages, commits or pushes. A
finding blocks the push and exits 1.

```bash
ai-sync push --dry-run --verbose
ai-sync push --verbose
```

Fix or remove anything the scan reports (an intentional false positive can
carry an inline `ai-sync:allow-secret <ruleId>` marker), then push again.
Never work around a block by committing in `~/.ai-sync` with plain `git`.

### 1.6 Review and apply the policy

```bash
ai-sync policy diff
ai-sync policy apply
ai-sync policy diff
```

The first diff shows what will change (exit 1 means differences exist; that
is expected here). `apply` ingests foreign rule text, then writes rules,
permissions, MCP, hooks and skills to each harness; it exits 1 on a conflict
and writes nothing in that case. Resolve the conflict and rerun. The second
diff should exit 0. To handle one harness at a time, add
`--harness claude|codex|opencode|pi`. A hook that was ingested from a harness
arrives quarantined; after reading it, activate it with
`ai-sync policy accept-hook <id>`.

Codex does not run rendered hooks until you approve them inside Codex.

### 1.7 Verify, then install the daemon

```bash
ai-sync verify
ai-sync daemon tick
ai-sync daemon install
ai-sync daemon status --check
```

`daemon tick` runs one iteration by hand: it pulls and applies when the remote
moved, then commits and pushes local changes (including `policy/`), scanning
everything it is about to push; a `blocked` result lists findings and must be fixed,
not retried. `daemon install` writes a launchd agent on macOS or a systemd
user timer on Linux (default every 300 seconds; `--interval <sec>` changes
it). `daemon status --check` exits 1 if the daemon is not installed or the
last tick failed.

Use the machine for a while before moving on.

## 2. Each other machine (mac-studio, bender, beast)

Do one machine at a time, in that order. For machine N:

### 2.1 Bootstrap

```bash
ai-sync bootstrap <sync-repo-url>
```

The repo URL is the same remote this Mac pushes to. `bootstrap` clones it and
applies the synced config to local directories. `bootstrap` has no dry run,
so rely on the backups from Prerequisites on a machine that already has config
you care about.

### 2.2 Create its age key and send the public key

Repeat 1.1 up to and including the `age-keygen -y` line on this machine, and
keep the private key local. Do not edit `policy/age-recipients.txt` here yet.

### 2.3 Add the recipient and re-encrypt (on this Mac)

On a machine that can already decrypt the store, add the new public key as a
new line in `~/.ai-sync/policy/age-recipients.txt`, then re-encrypt the store
to include it:

```bash
sops rotate --in-place --add-age "<new machine age1... public key>" ~/.ai-sync/policy/secrets.enc.yaml
```

The store is always encrypted to every line of `age-recipients.txt`, so the
recipient file and the encrypted file must agree. Commit and push both
together (`ai-sync daemon tick`, which scans before it pushes) before the new
machine runs `ai-sync pull`, or it cannot decrypt.

### 2.4 Pull, import, check

On the new machine:

```bash
ai-sync pull
ai-sync policy import
```

Read `policy/import-report.json` exactly as in 1.3, then run
`ai-sync secrets scan-history` as in 1.4 before anything is pushed from this
machine.

### 2.5 Apply, verify, install the daemon

```bash
ai-sync policy diff
ai-sync policy apply
ai-sync policy diff
ai-sync verify
ai-sync daemon install
ai-sync daemon status --check
```

Finish a machine completely (diff exits 0) before starting the next.

## 3. Verify the success criteria

From the spec's "Success looks like". Check on every machine:

- `ai-sync policy diff` exits 0, and `ai-sync policy diff --harness claude`
  (and `codex`, `opencode`, `pi`) each exit 0.
- Rules are not duplicated in Claude's loaded rules, and the HPC and HerdR
  rules appear in all four harnesses with the right per-machine paths
  (inspect the rendered `AGENTS.md` / `CLAUDE.md` files).
- Propagation: add a rule on beast, then wait about five minutes and confirm
  it appears in a new Pi session on this Mac with no manual step
  (`ai-sync daemon status` shows the last tick).
- The deny floor holds. Check the matcher without running a destructive
  command: feed the hook a payload and expect exit code 2.

  ```bash
  echo '{"tool_name":"Bash","tool_input":{"command":"rm -rf ~"}}' | ai-sync hook deny-floor; echo "exit $?"
  ```

  Also confirm in each of the four harnesses that the floor is rendered
  (`ai-sync policy diff --json` reports a `floor-enforced` item per harness).
- A 24-hour unattended Claude run shows zero permission prompts.
- No secret was added to the sync repo after migration: rerun
  `ai-sync secrets scan-history` and compare with the 1.4 report.
- `ai-sync verify` passes.

Do not continue to section 4 until every machine passes this section.

## 4. Archive agent-rules

Only after section 3 passes on all four machines. On each machine, remove the
`install.sh` symlinks first. Look before you remove:

```bash
ls -l ~/.claude ~/.codex ~/.config/opencode ~/.pi 2>/dev/null | grep -- '-> .*agent-rules'
```

For every symlink that points into `~/.agent-rules`, remove only that link
(`rm <full path of the link>`; never `rm -r` on a directory), then run `ai-sync policy apply`
so the generated file takes its place, then `ai-sync policy diff` (exit 0).
If a link points somewhere you did not expect, stop and ask.

When all machines are clean, and not before:

```bash
gh repo archive berlinguyinca/agent-rules
```

Keep your local `~/.agent-rules` clone for a while; `policy import` no longer
needs it once the rules live in the sync repo.

## Rollback

- Per-machine file changes: `policy apply` backs up what it overwrites under
  `~/.local/state/ai-sync/backups/policy/<stamp>/`. Restore the files you
  need from there, then run `ai-sync daemon status` to see whether the daemon
  should stay on.
- Stop the background job: `ai-sync daemon uninstall`.
- Bad import: `policy import` writes only under `~/.ai-sync/policy/` and does
  not commit, so discard the uncommitted `policy/` changes with `git` in the
  sync repo (review `git status` first).
- Bad push: revert the commit on the sync repo with a new commit
  (`git revert`); do not force-push.
- Secret found after push: rotate the secret first, then decide on a history
  rewrite yourself. ai-sync never rewrites history.
- Lost age key: generate a new key, have a surviving machine run the
  `sops rotate` step with the new public key, and drop the lost key from
  `policy/age-recipients.txt`. If no machine can decrypt, re-enter the values.
- agent-rules archived by mistake: `gh repo unarchive berlinguyinca/agent-rules`.
