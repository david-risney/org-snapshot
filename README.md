# Org Snapshot

A dependency-free Node.js CLI (Node 22+) that records a Microsoft Entra reporting subtree using Microsoft Graph v1.0. It tracks who entered or left the subtree, direct-manager changes, job titles, departments, and display names. It does not treat Microsoft Teams membership as a reporting relationship.

## Run it

If you're signed in to Azure CLI (`az login --allow-no-subscriptions`), run `.\org-snapshot.ps1 collect` without a config file. It uses the active Azure CLI tenant and tries to discover your org root. To pin the tenant or customize settings, copy `org-snapshot.example.json` to `org-snapshot.config.json` and replace `example.com` with your work tenant domain or UUID.

```powershell
.\org-snapshot.ps1 collect --config .\org-snapshot.config.json --verbose
.\org-snapshot.ps1 compare
.\org-snapshot.ps1 compare .\path\to\snapshots
.\org-snapshot.ps1 compare .\path\to\older.json .\path\to\newer.json --format ansi
.\org-snapshot.ps1 config --config .\org-snapshot.config.json --set auth.mode=azureCli
node .\cli.js collect --from .\path\to\previous-snapshot.json
```

The PowerShell launcher requires PowerShell 7.3+. On Windows it installs Node.js LTS with WinGet only if it cannot find Node 22 or newer. It forwards CLI arguments, preserves the working directory and exit code, and sends installer output to stderr. There are no npm dependencies or other provider tools to install.

`collect` starts a fresh capture, not a historical replay. `--from` reuses the effective configuration saved in a prior snapshot, including its resolved root and absolute output directory; it still needs current credentials and uses the currently installed tool version. `compare` is offline. Use `--atomic` to list individual changes even when grouping is enabled.

With no paths, `compare` looks in `snapshot.directory` from `org-snapshot.config.json` or the supplied `--config`, `--from`, and `--set` options. If no directory is configured, it uses the default `org-snapshot-output` folder. Pass a folder to override the search location. It uses the latest two distinct recorded capture times, taking the first filename in alphabetical order when files share a capture time. It ignores JSON reports and incomplete snapshots and only checks files directly in that folder. If the selected snapshots cover different org roots or tenants, pass two matching snapshot files explicitly. The newer snapshot still supplies the report settings unless you explicitly override them.

All three commands accept repeatable `--config FILE` and `--from SNAPSHOT` options. Sources apply left to right: later values win, and partial `auth`, `snapshot`, `report`, and `network` groups preserve settings they don't specify. Changing `auth.mode` replaces the previous mode's settings. A snapshot supplies its full stored configuration. After all sources, repeat `--set path=value` to override individual settings; later CLI overrides win. For `compare`, `--format` and `--atomic` are shorthand overrides for `report.format` and `report.groupChanges=false`, respectively. Use `--set snapshot.rootUserId=null` to re-enable root discovery with a delegated token. Relative directories supplied by a file resolve against that file; paths supplied with `--set` resolve against the current directory.

`config` prints the effective settings, including defaults, as JSON to stdout. It doesn't authenticate or call Azure CLI, so it prints `snapshot.tenantId: null` when the tenant will be discovered at collection time. Both `config` and `collect` read `org-snapshot.config.json` if present and no explicit sources were supplied.

Use `-h` or `--help` for the overview and usage syntax for all three commands. For details, run `collect -h`, `compare -h`, or `config -h`. The `config` help page lists all configuration keys, allowed values, and defaults. All help pages accept `--format auto|ansi|ascii|md|json`. The default, `auto`, uses ANSI on an interactive terminal and plain text (`ascii`) when piped or redirected.

```powershell
.\org-snapshot.ps1 collect --from .\previous.json --config .\network-overrides.json `
  --set network.batchConcurrency=2 --set network.concurrency=40
```

Successful `collect` and `compare` runs print the path they created and exit zero. Invalid input, a failed Graph branch, or a filename collision exits nonzero with no new final artifact. There is no built-in scheduler. For a scheduled run, use absolute paths to `node`, `cli.js`, and the config file, and provide credentials in the scheduler's run environment.

## Choosing the org

Without `snapshot.rootUserId`, the collector starts at the signed-in user and walks up their manager chain. It uses Graph's `department` as the team name, ignoring case and normalizing whitespace. Each manager must share a prefix of **more than three characters** with the labels accepted so far (trailing space doesn't count). In a fictional org, `Atlas Devices Engineering` and `Atlas Devices North` still match; `Corporate Operations` stops the walk and leaves the last `Atlas Devices North` manager as root. The label selects the root only; the snapshot includes all reports under it regardless of their own department.

`--verbose` (or `-v`) prints the decisions to stderr, including names and department labels, so avoid sending that output to shared logs. The tool requires an explicit root if it cannot find a boundary or the inferred subtree exceeds 2,000 people. Set `snapshot.rootUserId` to a manager's sign-in name (UPN), exact unique directory display name, or Entra user object UUID to skip discovery. If the display name is ambiguous, use the sign-in name. Snapshots store the resolved tenant and root UUIDs so comparisons and replay aren't affected by renames.

On an interactive terminal, `collect` displays a live progress table on stderr: the current phase, queued reads versus the highest queue depth seen so far, and a one-character spinner beside the total people discovered. The ready queue count excludes in-flight reads and retries waiting for backoff. Redirected stderr has no progress display, and `--verbose` replaces it with diagnostic logs. Stdout still contains only the snapshot path.

```powershell
.\org-snapshot.ps1 collect --set snapshot.tenantId=example.com --set 'snapshot.rootUserId=Alex Taylor'
```

## Authentication

Use an authorized work tenant. The collector follows each user's [direct reports](https://learn.microsoft.com/en-us/graph/api/user-list-directreports?view=graph-rest-1.0), including pagination. Graph returns one level per lookup. The collector uses profile fields returned with the reports when available. It records organizational contacts and Entra agent users without traversing their reports. Unrecognized directory-object types still stop collection rather than silently dropping a branch. The root has no parent *within* the recorded subtree.

Once the root is known, report pages and any extra profile lookups go into a shared queue. Workers send [JSON batches](https://learn.microsoft.com/en-us/graph/json-batching) of up to 20 reads. The default is one batch at a time. Set `network.batchConcurrency` to `2` to enable two; `network.concurrency` caps the total number of logical reads in flight (1–40, default 20). Smaller batches go out as soon as work is ready.

[Graph throttles each read separately](https://learn.microsoft.com/en-us/graph/throttling), even inside a successful HTTP 200 batch response. The collector retries only failed, retryable reads, honoring `Retry-After` when present within a bounded retry budget. It does not publish a partial snapshot. If throttled regularly, lower `network.concurrency` and avoid overlapping scheduled runs.

In addition to root selection, `--verbose` emits `Graph queue` JSON events to stderr with wall-clock and elapsed timestamps, operation and parent-operation IDs, queue depth, in-flight counts, batch durations, HTTP statuses, request correlation IDs when available, and retry delays. Queue events omit credentials, response bodies, and pagination URLs. Root-selection messages still contain names and department labels.

- **Automatic (default):** `auto` first tries your existing Azure CLI session. If `snapshot.tenantId` is omitted or `null`, it looks up the active tenant in `az`. If a tenant was explicitly configured and `az` can't acquire a token, it falls back to `ORG_SNAPSHOT_GRAPH_TOKEN` (or the variable named by `auth.tokenEnv`). It doesn't start an interactive login or switch credentials after a Graph request fails. Use `--set snapshot.tenantId=YOUR_TENANT` to pin a tenant without a config file.
- **Azure CLI only:** With `az` installed, sign in with `az login --tenant YOUR_TENANT --allow-no-subscriptions`. Set `auth.mode` to `azureCli` to disable fallback. Your tenant must allow the Azure CLI session to read the required Graph directory data.
- **Manual token only:** Set `auth.mode` to `accessToken` to use the environment token directly and skip Azure CLI. For automatic org discovery, supply a delegated Microsoft Graph token for the configured work tenant with `User.Read.All`; basic profile access alone does not cover department and the manager chain.
- **Unattended:** Set `snapshot.rootUserId` and `auth.mode` to `clientCredentials`. Provide the app registration's client UUID in `ORG_SNAPSHOT_CLIENT_ID` (or the environment variable named by `auth.clientIdEnv`), or set `auth.clientId` explicitly. Grant Microsoft Graph application permission `User.Read.All` with tenant-admin consent. Provide the secret in `ORG_SNAPSHOT_CLIENT_SECRET`, or the environment variable named by `auth.clientSecretEnv`. The app grant is broader than the configured root; approve and protect it accordingly.

## Output and comparison

Snapshots and reports both default to `org-snapshot-output` beside the first config file. Set `snapshot.directory` and `report.directory` independently to change where each is written. Comparison starts with the newer snapshot's report settings and applies any supplied overlays. Output locations must support hard links, used to publish finished files atomically without overwriting existing files (e.g., local NTFS).

`snapshot.name` defaults to `org-snapshot-{timestamp}.json`; `report.name` defaults to `org-report-{timestamp}.md`. Both templates use Windows-safe UTC timestamps such as `2026-01-01T08-30-00-000Z`. Report templates can also use `{from}` and `{to}` for the two snapshot times. Use filenames, not paths, and retain `{timestamp}`. Reports use `.ansi`, `.txt`, `.md`, or `.json` based on the selected format, replacing the template's suffix.

Set `report.format` or pass `compare --format auto|ansi|ascii|md|json`. The default, `auto`, always writes Markdown, whether or not stdout is a terminal. Markdown also accepts `md` or `markdown`. In a compatible PowerShell terminal, use `Get-Content -Raw <report.ansi>` to display an ANSI report. ASCII uses plain-text borders and no terminal escapes while preserving Unicode names and titles. JSON contains the comparison scope, capture metadata, and structured changes. The CLI prints the report path in all formats. `collect` always writes JSON snapshots; its format cannot be changed.

The JSON snapshot contains the schema version, collector version, capture start and end in UTC, effective settings, and every captured user's ID, direct manager ID, Graph `type` (`#microsoft.graph.user`), display name, email (Graph `mail`), job title, and department. Older snapshots without a `type` on user entries are still readable. The Graph user type describes the directory object, not whether it represents a distinct person. Credentials are not saved. This is a directory read over a time window, not a transactional view; changes during a capture can affect the result. Graph provides current state, so no changes before the first snapshot can be reconstructed.

The separate `directoryObjects` array records organizational contacts and agent users with their ID, manager ID, Graph type, and any available display name, email, job title, or department. Unavailable fields are `null`; the collector makes no extra requests for them. Reports list directory-object additions, removals, manager moves, and field changes separately from people changes; they are not grouped. If either snapshot predates directory-object capture, reports mark that comparison unavailable (`changes.directoryObjects: null` in JSON).

Reports use names and available email addresses instead of person and directory-object UUIDs, including in JSON. Matching still uses snapshot UUIDs, so changing an email address is a profile change, not a departure and addition. Older snapshots without email remain readable and don't trigger email changes just because the newer snapshot captures the field.

The report compares two complete snapshots of the same tenant and root. By default, it groups a departed manager whose direct reports all moved up to that manager's boss, or an apparent replacement where a newcomer under the same boss inherits exactly the departed manager's direct reports. Other cases fall back to individual changes. Set `report.groupChanges` to `false` or pass `--atomic` to disable grouping. A departure means leaving the tracked subtree, not necessarily leaving the company. An unchanged reporting edge is not reported just because someone higher in the branch moved.

Snapshots and reports contain employee data. Keep them in a restricted directory (set Windows ACLs explicitly as needed), outside source control, and apply your organization's retention policy. The default output and config paths are Git-ignored.
