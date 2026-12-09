# Org Snapshot

Capture a Microsoft Entra reporting tree with Microsoft Graph and compare dated snapshots to see who entered or left the tree and whose manager, name, email, title, or department changed. This tracks reporting relationships, not Microsoft Teams membership. It cannot reconstruct changes from before your first capture.

## Quick start

From the repository directory, sign in to Azure CLI with an account authorized to read the directory:

```powershell
az login --allow-no-subscriptions
node .\cli.js collect
# Collect again later, then compare:
node .\cli.js collect
node .\cli.js compare
```

Requires Node.js 22+ and has no npm dependencies. You can also use `.\org-snapshot.ps1` in PowerShell 7.3+; on Windows it tries to install Node.js LTS via WinGet if no supported Node is available.

`collect` writes a JSON snapshot. `compare` runs offline and writes a Markdown report by default. Both print the output path on success. **Snapshots and reports contain employee data.** Keep them in restricted storage and out of source control. Git ignores the default `org-snapshot-output` directory and `org-snapshot.config.json`, but not arbitrary custom paths.

## Choose what to capture

By default, `collect` uses the active Azure CLI tenant and walks up from the signed-in user. It picks the highest manager whose normalized `department` still shares a prefix longer than three characters with the departments encountered so far. All reports below that root are included regardless of their own department. Set an explicit root if discovery cannot find a boundary or the inferred subtree exceeds 2,000 directory objects.

```powershell
node .\cli.js collect --set snapshot.tenantId=example.com --set 'snapshot.rootUserId=Alex Taylor'
```

Use a tenant domain or UUID. The root can be a sign-in name (UPN), a unique display name, or an Entra user object UUID. Snapshots store the resolved tenant and root IDs.

## Compare snapshots

With no paths, `compare` finds the two latest distinct capture times in the configured `snapshot.directory` or, by default, `org-snapshot-output`. Pass a folder to search there, or pass two files in older-first order. The snapshots must cover the same tenant and root.

```powershell
node .\cli.js compare .\path\to\snapshots
node .\cli.js compare .\older.json .\newer.json --format json
```

Reports use names and available email addresses; matching uses directory IDs. Changes are relative to the captured tree, not necessarily hires or departures from the company. Reports can group related manager departures or apparent replacements; use `--atomic` to list individual changes. Organizational contacts and agent users are recorded and compared separately when both snapshots contain that data.

## Configuration and authentication

Copy [the example config](org-snapshot.example.json) to `org-snapshot.config.json` and replace or remove the example tenant. `collect` and `config` read that file by default. Repeat `--config FILE` and `--from SNAPSHOT` to layer settings in order, then use `--set path=value` to override them. `--from` reuses stored settings, including resolved IDs and absolute paths; it does not replay a capture or supply credentials. `compare` uses the newer snapshot's report settings unless explicitly overridden.

| Auth mode | Setup |
| --- | --- |
| `auto` (default) | Tries Azure CLI first. With an explicit tenant, falls back to the configured environment token if Azure CLI can't obtain a Graph token. |
| `azureCli` | Uses Azure CLI only. |
| `accessToken` | Requires an explicit tenant and a Graph token in `ORG_SNAPSHOT_GRAPH_TOKEN` (or the variable named by `auth.tokenEnv`). Automatic root discovery requires a delegated token. |
| `clientCredentials` | Requires an explicit tenant and root, an Entra application with tenant-approved Graph permissions, a client ID (`auth.clientId` or `ORG_SNAPSHOT_CLIENT_ID`), and a secret (`ORG_SNAPSHOT_CLIENT_SECRET` by default). |

See Microsoft's [direct reports API documentation](https://learn.microsoft.com/en-us/graph/api/user-list-directreports?view=graph-rest-1.0) for permission requirements. Credentials are not saved in snapshots. `collect --verbose` can log names and departments; avoid sending its output to shared logs.

Run `node .\cli.js config --help` for setting names and defaults, or `node .\cli.js config` to print effective settings without contacting Graph. Set `snapshot.directory` and `report.directory` independently as needed; both locations must support hard links so the tool can publish completed files without overwriting existing files. `compare --format` supports `md`, `json`, `ascii`, and `ansi`.

## Tests

Run `npm test`. The suite uses synthetic data and mocked Graph responses; no Azure login is needed.

## GitHub Copilot CLI plugin

```powershell
copilot plugin marketplace add david-risney/org-snapshot
copilot plugin install org-snapshot@org-snapshot
```

The plugin bundles the CLI and the `org-snapshot` skill. In a new Copilot CLI session, ask it to compare existing snapshots or collect a new one. Node.js 22+ is still required.
