# Pi gateway-only policy

Every Pi instance in the fabric points at one gateway, `https://llm.metabolomics.us/v1`.
Pi's `models.json` holds the device's API key, so it is never synced; ai-sync
checks and repairs the local file instead.

- `ai-sync pull` (non-dry-run) checks `~/.pi/agent/models.json` of the enabled
  `pi` environment. Providers whose `baseUrl` host is not allowed, whose `baseUrl` is not
  `https:` (loopback hosts excepted; any port is fine), or that have
  no valid `baseUrl`, are removed after a backup (`models.json.bak-<stamp>-<uuid>`
  next to the file, same mode, holds the key). The 5-minute timer runs pull, so
  drift cannot persist.
- `ai-sync verify` reports each such provider as an error with code
  `PI_PROVIDER_NOT_GATEWAY` (read-only; never repairs).
- Output names provider ids and hostnames only, never URLs, keys or file contents.
  An unreadable or malformed `models.json` is a warning; it is never rewritten.

Configure in `tools/sync-config.json` (see [`sync-config.md`](sync-config.md)):

| Field              | Default                   | Meaning |
| ------------------ | ------------------------- | ------- |
| `piGatewayHosts`   | `["llm.metabolomics.us"]` | Allowed hostnames. `["*"]` disables the policy. Hosts are compared case-insensitively, without IPv6 brackets or a trailing dot. |
| `piGatewayRepair`  | `true`                    | `false` only reports on pull. |

CLIs older than this change reject a config containing these keys (strict schema), so
roll out the CLI before adding them to a sync repo.
