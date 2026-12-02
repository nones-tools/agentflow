# Local state and configuration

## Layout

The default user root is `~/configs/nones/agentflow`. An explicit
`AGENTFLOW_HOME` overrides it for tests and profiles requiring isolation.
Use absolute resolved paths. New code accepts an injected root for tests and
never relies on changing the user's home environment.

```text
~/configs/nones/agentflow/
  config/agentflow.{json,ts,js}
  state.db
  runtime/
  cache/scripts/<sha256>/
  logs/<run-id>/
  artifacts/<run-id>/
  skills/manifest.json
```

`state.db` is the canonical local catalogue and execution database. The
global daemon owns the default database. Existing explicit state and socket
overrides remain available for isolated daemons with separate histories. Keep
the default socket inside `runtime/`. On an overlong path, derive a short,
owner-only directory from the canonical data root and uid, or report a clear
config error with the explicit socket option. Reject unowned roots, symlinks
for managed data directories, and non-private state. Directories are 0700,
files are 0600. Validate paths before use, and never chmod unrelated existing
files.

## Configuration discovery

Resolution order, weakest first:

1. Built-in defaults.
2. The single global `config/agentflow.json`, `config/agentflow.ts` or
   `config/agentflow.js`. If none exists, allow the former XDG/home JSON
   default as a compatibility source and report its origin.
3. The single `agentflow.json`, `agentflow.ts` or `agentflow.js` in the
   directory from which the CLI was invoked. Keep the existing
   `agentflow.config.json` alias. Use it when no canonical project config
   exists. If multiple canonical files exist at one level, fail and print
   candidates. Do not search ancestor directories or use the script path to
   choose the project.
4. An explicit `--config` or `AGENTFLOW_CONFIG` replaces the project source.
   The command flag wins and the global defaults still apply.
5. Existing CLI flags and environment overrides retain their documented
   precedence. Help, version, skill and update commands do not execute project
   config.

Each layer is a JSON object or a JS/TS module with a synchronous default-exported
plain object. Validate after loading and after merging. Resolve relative paths
against the file that supplied each value. Merge profile maps by profile ID.
If a higher layer defines a profile ID, its entire profile replaces the lower
entry. Scalars are replaced. Reject unknown or malformed fields with the file
and field in diagnostics. Explicit environment references for provider
credentials keep current semantics. Exclude resolved values from logs.

Auto-discovered JSON is data. TS/JS is executable, so require a trusted
canonical file hash for auto-discovered project code. Record trust locally
through `agentflow config trust [path]`. Source changes require re-trust.
Explicit `--config path` authorizes that file for the invocation. Check
trust before dynamic import. For v1, prohibit relative/dynamic imports in
auto-discovered executable configs unless their full resolved local graph
is included in the trusted hash. Trust of the entry alone cannot authorize
an imported file that can change independently. Do not execute configs while
producing a file-only trust or discovery preview.

The running daemon captures its global config on startup. A command starting
a new run may register the validated project layer as data over the owner-only
socket. Bind each project profile to its project ID and config digest. Persist
only the settings and references required for recovery. Resolve secret
references in daemon memory. A profile called `local` in two projects
therefore has two separate bindings, while both may share a quota group.
Read-only commands never register or reload profiles. Already-admitted work
keeps its effective profile and provider session. Changed settings require
a new launch or an audited amendment that explicitly targets queued work.

## SQLite and migration

Continue using `bun:sqlite`. Add versioned migrations to the current store
using `PRAGMA user_version`, WAL, indexed queries, transactional changes to
state and events, and bounded read pages. Serialize migration with the daemon
lock. Existing schema is migration input, including a baseline without a user
version. Back up or produce a consistent SQLite snapshot before a migration
that cannot be rolled back by its transaction. A newer unsupported schema
fails with a message identifying the required compatible AgentFlow build.
Do not copy a live SQLite main file without
its WAL state.

Persist canonical project ID and directory, nullable display name, timestamps,
kind, config origin and redacted public settings, and revision IDs on runs.
Names are mutable and may repeat. Run IDs and lineage are immutable. Lookup by
name requires an unambiguous project match. List collisions with IDs. Existing
runs retain IDs and may have unknown display names and script provenance.
Use `agentflow run <script> --name <label>` or optional run metadata passed to
`flow.start()`. Record a separate invocation ID so multiple runs from a single
script share provenance without becoming one run. A script-provided run name
wins over the invocation default. Persist a rename as an event with old and
new values. CLI requests attach the canonical project and invocation metadata
before the first start. Embedded SDK clients may omit it.
Default history stays global across CLI invocations and repositories. Detect
legacy state and retain explicit access while it is still in use. Define
`agentflow state import --from <dir|db> --dry-run` and an explicit apply that
copies records transactionally, retains IDs and media, and reports conflicts
without deleting the original. Never start a second scheduler on the same
state. Do not import active execution as pending.

## Script snapshots

At `agentflow run`, snapshot the exact entry bytes before invocation, with
SHA-256, canonical source path, project ID, Bun and CLI versions, and a
manifest of discoverable local import digests. Deduplicate identical bytes.
Capture local imports only within the trusted project. Store private blobs
by digest and reference them from SQLite. Verify size and digest on read.
Write a blob through an atomic rename before the transaction that references
it. A size-limit or storage failure is visible. Garbage-collect only
unreferenced data after a grace period. Keep source tied to retained runs.
If source changes while being loaded, report the mismatch and withhold a
replayable provenance claim. For legacy scripts, imports through dynamic
paths, packages, or outside the project can mark the snapshot incomplete.
Executing the original path preserves `import.meta` and relative semantics.
The raw source cache supports inspection. Resume durable plans from a persisted,
validated plan and rebind registered handlers by version. Never rerun top-level
JavaScript to recover a daemon process.

## Acceptance

Test a matrix of tiers, same-tier ambiguity, relative paths, explicit
overrides, changed trusted sources, symlink escapes, redaction, and JSON/TS/JS
compatibility. Verify names and config origin after restart. On an old database,
verify IDs, provider session links, events, task data and artifact paths survive
migration or explicit import. Confirm two identical scripts share a blob,
while edits produce a new digest and the old run still references its snapshot.
