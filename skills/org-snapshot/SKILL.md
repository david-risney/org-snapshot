---
name: org-snapshot
description: Capture dated Microsoft Entra reporting-tree snapshots with Org Snapshot, compare existing captures for manager and profile changes, or configure the CLI. Use for reporting hierarchies, not Microsoft Teams membership.
---

# Org Snapshot

Use the bundled CLI with Node.js 22 or newer. Resolve `cli.js` two directories above this `SKILL.md` (the plugin root) and invoke it as `node "<absolute path to cli.js>" …`. Run from the user's approved data directory, not the plugin installation directory. Relative CLI paths and default output locations depend on the working directory and config.

- **Collect** only when the user requests a live directory capture. Run `collect` with the intended config and scope. By default it tries the existing Azure CLI session and infers a root from the signed-in user's manager chain. To pin the scope, use `--set snapshot.tenantId=example.com` and `--set snapshot.rootUserId=manager@example.com` with the actual tenant and root. Do not switch accounts, widen the scope, or start a login without the user's direction.
- **Compare** offline. Run `compare` for the latest two distinct captures in the configured directory, `compare "<folder>"` for another directory, or `compare "<older.json>" "<newer.json>"` for an explicit pair. Both captures must cover the same tenant and root. For a collect-and-compare request, compare only after collection succeeds and verify that the new snapshot is the newer input.
- **Configure** without contacting Graph: use `config --help` for keys and defaults or `config` to inspect effective settings. Use `--config "<file>"` for a settings file and `--from "<snapshot>"` to reuse embedded settings, including resolved identifiers and output paths. Reusing settings does not replay a capture or supply credentials.

The CLI prints the artifact path on success. Use `compare --format json` for structured summaries; `--atomic` disables grouping for people changes. Report failures rather than treating them as no change. If one snapshot lacks directory-object data, describe that part of the comparison as unavailable.

Keep credentials in Azure CLI or the configured environment variables, never in command arguments or messages. Keep snapshots, reports, and verbose logs in restricted storage outside source control and the plugin cache. Summarize only the requested changes; do not dump raw directory records or upload generated files.
