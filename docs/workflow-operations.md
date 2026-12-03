# Operating workflows: inspect, logs, lifecycle and updates

This guide covers the commands that operate an already-structured, long-lived
set of runs. Normative behavior lives in
[docs/specs/workflow-operations](specs/workflow-operations/README.md); this page
is the short, task-oriented version. Shared wire names are listed in
[docs/contracts.md](contracts.md#workflow-operations-02-in-progress).

This guide describes the development branch for 0.2.0. Use
`agentflow <command> --help` to check the commands in your installed version.

## Commands

| Command                       | Purpose                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `config trust [path]`         | Trust an executable project configuration by content digest.                                           |
| `run <script> --name <label>` | Assign a display name to runs started by a Bun script. A name supplied by the script takes precedence. |
| `inspect [run\|name]`         | Read run details and status counts from the local database.                                            |
| `logs <run>`                  | Read diagnostic records by agent, step, level and cursor.                                              |
| `stop <run>`                  | Pause admission and allow in-flight turns to settle.                                                   |
| `continue <run>`              | Continue eligible queued work.                                                                         |
| `shutdown [--grace <d>]`      | Drain the daemon and release its SQLite and socket ownership.                                          |
| `restart`                     | Drain and replace a compatible CLI-managed daemon.                                                     |
| `skill list`                  | Show packaged skills and installed versions.                                                           |
| `skill install`               | Install packaged skills for a selected agent and scope.                                                |
| `update --check`              | Check the registry for an update to a Bun global installation.                                         |

## Typical session

```sh
# Terminal 1: trust executable project config, then start the daemon.
agentflow config trust ./agentflow.ts
agentflow serve

# Terminal 2: start, name and follow one workflow.
agentflow run ./review.ts --name review-main
agentflow inspect review-main --follow
agentflow logs review-main --agent reviewer --level error

# Drain for maintenance, then run the daemon again afterwards.
agentflow stop review-main
agentflow shutdown --grace 30s
agentflow serve
agentflow continue review-main
```

Labels are for people. For anything that mutates state or is scripted, capture
the exact run ID that `inspect` or `runs` reports and pass that ID. Display names can repeat. The CLI asks for an ID when a name is ambiguous.

## Choose the right command

- Look at runs and their steps: `inspect`. Read-only; it does not admit work.
- Find out why a step failed: `logs` with `--agent`, `--step` and `--level`.
- Pause work but keep the daemon and the run for later: `stop`.
- Shut the daemon down cleanly for an upgrade or a host change: `shutdown`.
- Replace a running daemon with a new one on the same state: `restart`.
- Resume work after a stop or a daemon restart: `continue` (whole run) or
  `resume <run> <agent>` (one agent, unchanged from 0.1.1).
- Discard a run permanently: `cancel`. `cancel` stays terminal; there is no
  `continue` for a cancelled run.
- Install instructions for the agent you use: `skill list`, then
  `skill install`.

## Inspect and logs

```sh
agentflow inspect                      # recent runs
agentflow inspect <run-id|name>         # one run: header and timeline
agentflow inspect <run-id|name> --follow
agentflow inspect <run-id|name> --json  # versioned snapshot, NDJSON with --follow
agentflow logs <run> --agent <id> --step <id> --level <level>
agentflow logs <run> --after <cursor> --limit <n> --follow --json
```

- `inspect` shows a run header (ID, name, project, script digest, revision,
  lifecycle reason, daemon generation, elapsed time) followed by named phases,
  rounds and ordered steps.
- Status counts are explicit. A total step count never means the run succeeded:
  the breakdown lists `succeeded`, `failed`, `paused`, `blocked`, `skipped`,
  `cancelled` and `interrupted` separately.
- `--json` emits a versioned snapshot with a next cursor and a high-water mark.
  `inspect --follow --json` emits an initial snapshot and updates. For
  paginated log delivery, pass the last `logs` cursor with `--after`.
- In `inspect`, executed work is reported as recorded — including the
  daemon generation, process activity and whether a run is running, waiting on
  quota, stopped or stale. A stopped run is not shown as failed.
- `logs` pages are bounded. When data is omitted it is marked as omitted,
  redacted, truncated, disabled or unsupported — never shown as success. Raw
  tool arguments and unbounded results are excluded from the default output.
- Both commands read local state, so they remain usable when the daemon is down
  (state is read from the local database) and show staleness during an outage.

## Lifecycle: stop, continue, shutdown, restart

| Action     | Effect                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------- |
| `stop`     | Operator pause: no new admissions; admitted steps settle by default. Persisted.          |
| `continue` | Reopen admission and continue persisted ready steps. Refused for cancelled or completed. |
| `shutdown` | Drain the daemon, commit checkpoints and receipts, release the database and socket.      |
| `restart`  | Drain the old daemon generation, wait for its lock, start a compatible daemon, report.   |
| `cancel`   | Terminal cancellation (unchanged).                                                       |

`agentflow continue <run>` uses the same semantics as run-level `resume`. The
existing `agentflow resume <run> <agent>` still addresses a single agent and is
not replaced.

`shutdown` and SIGINT/SIGTERM share one lifecycle: drain first, then release.
Within the grace period the daemon refuses new admissions but still answers
read-only `status`, `inspect` and `logs`. Concurrent shutdown requests share one
operation. At the deadline, accepted or uncertain work is preserved for
reconciliation rather than guessed at.

## Safe resume and recovery

Recovery is designed so that a stop, a restart or a crash never turns into a
duplicated or silently lost side effect.

1. An operator `stop` survives a daemon restart. A run stopped on purpose does
   not start itself again; `continue` is the explicit signal to resume.
2. Recovery reconciles in-flight work before admitting dependent steps. A
   supported live provider session is reattached; a proven terminal outcome is
   imported; an attempt proven never to have been admitted is requeued.
3. Anything uncertain — a receipt lost after a request was sent, an unknown
   subprocess exit — becomes `interrupted` and stays visible in `inspect` and
   `logs`. It is not retried automatically.
4. An interrupted or unknown effect needs an explicit operator decision that
   records evidence before a new attempt starts. Unknown work never becomes a
   silent retry.
5. Finished results, artifacts, session IDs and ordering are preserved across
   restart. A Goal with a saved follow-up resumes from that checkpoint in its
   existing provider session. If the run was stopped by an operator, use
   `continue <run>` to admit the follow-up and subsequent waves.
6. Durable plans resume from the persisted plan and registered handlers.
   Recovery never re-runs a legacy script's top-level code.

Practical checklist before you trust a resumed run:

- Run `agentflow inspect <run> --json` and confirm no step is still
  `interrupted` or `blocked` without a recorded resolution.
- Check `agentflow logs <run>` for `restart` and reconciliation entries.
- Continue only after the decisions above are explicit; `continue` does not
  resolve unknown effects for you.

## Configuration trust

Project config is discovered, weakest first: built-in defaults, the global
config, then a single project `agentflow.json`, `agentflow.ts` or
`agentflow.js` (plus the 0.1.1 `agentflow.config.json` alias in this
checkout). `--config` / `$AGENTFLOW_CONFIG` replaces the project layer. Full
resolution and merge rules are in
[docs/specs/workflow-operations/local-state.md](specs/workflow-operations/local-state.md).

An executable config registers imported `providers`, `strategies`, and
optional `modules`. Install those packages where the config can resolve
them. JSON carries data fields and can inherit an executable global config.
Programmatic callers can supply the same registrations directly to core.
Only extension lists declared in a project config replace their inherited
global lists. Use `[]` for a list the project should clear.

- A JSON config is treated as data. A `.ts`/`.js` config is executable code, so
  an auto-discovered project `.ts`/`.js` config must be trusted before it is
  imported.
- `agentflow config trust [path]` records trust for the exact file hash. Edit
  the file and it is untrusted again until you re-trust it.
- `--config <path>` authorizes that one file for that invocation.
- Help, version, skill and update commands do not execute project config.
- Never put secrets in config; keep credential references only, as in 0.1.1.

## Skills: install and update

```sh
agentflow skill list
agentflow skill list --json
agentflow skill install agentflow --target codex --scope user
agentflow skill install --all --target opencode --scope project --dry-run
agentflow skill install --all --target codex --scope user --replace
```

- Skills install from the release-matched files inside the installed CLI
  package. No network request is made for installation.
- Codex user scope uses `$CODEX_HOME/skills` when set and otherwise
  `~/.agents/skills`. Codex project scope uses `.agents/skills`. OpenCode
  uses its user configuration directory or the project's `.opencode/skills`.
  Run `agentflow skill install --dry-run` to see the resolved paths.
- The installer keeps a manifest per destination root, recording managed paths,
  checksums and the installed version. Reinstalling identical content is a
  no-op.
- A file you edited after install is protected. An upgrade reports the
  conflict and leaves your file alone until you pass `--replace`, which writes
  a `.agentflow-backup` copy first.
- 0.6.1 ships the authoring skill as `agentflow`; earlier releases used
  `opencode-workflows`. Install the new name and review the old directory.
  The installer does not delete an old skill directory it does not manage, so
  local edits are never removed silently. Remove the legacy directory manually
  after verifying the renamed skill.

## CLI update

```sh
agentflow update --check          # report current, available and channel
agentflow update                   # apply the stable npm release
agentflow update --version <semver>
agentflow update --with-skills     # update the package and its installed skills
```

- `--check` is read-only and installs nothing.
- `update` acts on a Bun global installation in its real install root. Inside a
  workspace or a local install it reports the matching command instead of
  changing project dependencies.
- A concurrent update is refused. Before applying an update to a running
  installation, use `agentflow shutdown` to drain work and release the lock.
- `--with-skills` applies the conflict rules from `skill install`. Set
  `--target` and `--scope` to choose the destination.

## Migrating from 0.1.1

The default state directory is under `~/configs/nones/agentflow`. To keep
operating an existing store directly, pass its location with `--state-dir`.
The daemon applies versioned schema migrations when it opens that store.

To move compatible SQLite state, review the import report first.

```sh
agentflow state import --from /path/to/old/state --dry-run
agentflow state import --from /path/to/old/state --apply
```

The importer writes to a new target and leaves the source in place. Review
artifact paths in the report before moving or archiving the original files.
