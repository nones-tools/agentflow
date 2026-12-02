# Inspection, logs and artifacts

## CLI and RPC

`agentflow inspect [run-id|name] [--follow] [--json] [--project <path>]`
shows recent runs when the selector is omitted. `--phase`, `--round`,
`--agent`, and `--failed` narrow the view. Provide snapshot plus
cursor-based continuation through additive RPC methods. JSON mode emits a
versioned snapshot and, with follow, newline-delimited updates. Each page has
a next cursor and a high-water mark. Fetch the initial snapshot and cursor
in a single read transaction. Use indexed keyset pagination for runs, steps,
events and history. Keep page counts bounded and limit individual records so
an active run cannot exceed the IPC response limit.
Default to 100 records per page, with a hard maximum of 500 and a
response-size cap that can shorten a page. Resume from the last delivered
cursor when a page is truncated. Even in
human-readable mode, keep a separate cursor representation for machines.

The run header shows ID, name, project, script digest, revision/parent,
lifecycle reason, active daemon generation and elapsed time. The timeline
groups named phases, rounds and ordered steps. Step kinds include agent,
script and gate. For a 0.1.1 run, derive phases from waves and steps from
agents without inventing rounds. Distinguish succeeded, failed, paused,
blocked, skipped, cancelled and interrupted. Current and total counts are
separate. Versioned details expose attempt, model, quota group, reason and
timestamps. A completed step count covers any terminal status and has an
explicit breakdown.

Inspect observes execution already registered by AgentFlow. Include the
daemon generation, process IDs when AgentFlow actually started the process,
last activity and whether it is running, waiting on quota, stopped, or
stale. Identify an externally hosted endpoint by its session.
Treat PID reuse and recovered process ownership
explicitly. Support read-only inspection from SQLite when the daemon is
down. Follow can reconnect by cursor and display staleness during outage.
Keep existing `status`, `watch` and `attach` response shapes intact.

## Mandatory diagnostic logging

`agentflow logs <run> [--agent <id>] [--step <id>] [--level <level>]`
supports `--after`, `--limit`, `--follow` and `--json`. Keep bounded
structured logs for admission, start, stop, retries, 429/cooldown,
configuration changes, model, subprocess exit code, scheduler and script
failures, provider/tool activity, checkpointing and lineage. Record process
stdout/stderr from registered steps only, with bounded chunks and explicit
truncation markers. A failed operation yields a stable code, safe summary
and a linkable log sequence even when the provider is offline.

Persist diagnostic events and their state transitions transactionally in
SQLite. A private per-run JSONL log under `logs/<run-id>/` is a projection
from durable cursors. Rotate at a configurable size, regenerate from events
and report projection errors. Never turn a failed projection into a fictitious
successful write. If mandatory audit data cannot be persisted, surface the
write failure and stop admitting work that requires a recorded receipt.
Do not silently erase run or failure history.

Represent tool activity with safe names, timestamps, state, exit status and
bounded scrubbed summaries. Record normalized visible conversation history
in the owner-only store, subject to configurable retention. Never ingest
private model reasoning, full auth/config dumps, resolved secret references
or raw provider headers. Default output excludes raw tool arguments and
unbounded results. Include explicit omitted, redacted, truncated, disabled
and unsupported states so missing data does not look like success.

## Provider history and usage

Add optional normalized provider capabilities for history and usage. Page
OpenCode transcript entries by provider cursor and use stable provider
message and part IDs to upsert changes. Ingest incremental events, reconcile
missing history without sending prompts, and store the newest diagnostic
safe view for offline reading. Distinguish provider down from an empty
transcript. Define counters for input, output, cached input and cache write
against the provider's actual semantics. Unknown values stay unknown.
Aggregate completed and partial attempts once. Duplicate SSE or cursor
replay cannot double-count usage. Provider model IDs belong to attempts.

## Artifacts

Extend declared artifacts with finite presentation types for table,
Markdown/HTML and downloadable files while keeping JSON/text/file output
compatible. A catalogue lists versions, schema result, size, content type,
stored digest, originating phase, round, step and attempt. Partial artifacts
appear with a visible state while the run is active. The primary terminal
output still obeys required artifact validation. Validate table columns and
rows, cap preview size, and handle untrusted HTML as inert data. Store files
inside the private root or safely copy the approved bytes there with a digest.
Reuse in an amended run only with verified provenance and safe access.

## Acceptance

Verify pagination and socket limits at the scale in the index. Disconnect
and reconnect a watcher, truncate a large log line, resume from its exact
cursor, simulate SQLite write failure and restart with the provider offline.
Verify log correlation to run, phase, step, agent, and attempt. Test token
upsert and redaction against synthetic provider payloads. Validate one live
table preview, its historical version and a blocked required artifact.
