# AgentFlow test harness

Owned by `test/` only. This is an offline, deterministic harness. It never runs
the installer, launches live models or child agents, or performs network or Git
operations. It writes only to freshly created temporary directories plus a
throw-away Unix socket under `/tmp`, and isolates `HOME`, `XDG_*`, and
`AGENTFLOW_STATE_DIR` for every child process.

The harness uses a deterministic fake CLI for its contract fixtures. The root
`bun run test` runs the whole suite; the optional real-CLI and core suites run
only when their environment prerequisites are set. From `test/`,
`bun run test:offline`, `bun run test:cli` and `bun run test:core` select one
suite. A skipped integration suite is not a passed integration run.

`test/e2e/dynamic-workflow.test.ts` also starts two real source CLI daemons with
independent temporary state. It runs Bun commands, fills a reserved wave from
earlier output, reads two simulated Beads boards in parallel, and verifies logs
by invocation and step attempt. Run it with
`bun test test/e2e/dynamic-workflow.test.ts`.

## What is covered offline, with no product build

`test/harness.test.ts` always runs and proves:

- native Bun loading of a `.ts` fixture and a `.js` fixture;
- start, same-run `append`, `status`, and `attach` event-cursor behavior;
- append rejection after `seal` without mutating the run;
- a structured goal result (`decision: "reached"`, turns and verifier);
- selected JSON/text artifact stdout, with diagnostics kept off stdout;
- missing-artifact failures on stderr.

The fake uses `test/support/fake-runtime.ts` and is deliberately limited to the
contract surface in `docs/contracts.md`. The fixtures are the same files used by
the optional real-CLI suite:

- `test/fixtures/wave-workflow.ts`
- `test/fixtures/wave-workflow.js`
- `test/fixtures/goal-workflow.ts`
- `test/fixtures/artifact-workflow.ts`

## Run the always-on offline suite

Harness only, from the repository root:

```sh
bun test test/harness.test.ts
```

From `test/`:

```sh
cd test
bun test
```

Root integration command, which enables both opt-in suites against the workspace
source CLI and core:

```sh
bun run test:integration
```

The requested repo-wide matching command also works but may include other
workspace test files:

```sh
bun test test
```

The fake-CLI tests never skip. The opt-in suites below skip themselves when
their explicit environment prerequisites are absent; a skipped real-CLI/core
suite must not be reported as a passed integration run.

## Optional: real built CLI against a standalone deterministic daemon

The product CLI does **not** start a daemon for `run`; it connects to an
existing core server socket. This suite therefore starts
`test/fixtures/test-server.ts`, a local test-only composition of the workspace
core package with a deterministic adapter and workflow/goal strategies,
on a dynamic Unix socket under `/tmp`. It never calls `agentflow serve`, never
uses OpenCode, and never opens the network.

Prerequisites:

1. Workspace packages installed: `bun install`.
2. The workspace core package importable in this Bun process with
   `createEngine` and `serve`.
3. `AGENTFLOW_CLI` pointing to an existing source or built CLI entrypoint.

Exact command:

```sh
bun install
AGENTFLOW_CLI="$PWD/apps/cli/src/main.ts" bun test test/e2e/cli.test.ts
```

Packed or built executable:

```sh
AGENTFLOW_CLI="/absolute/path/to/built/agentflow" bun test test/e2e/cli.test.ts
```

If `AGENTFLOW_CLI` is unset or points to a missing file, the real-CLI suite is
skipped and the always-on fake-CLI suite still runs. If `AGENTFLOW_CLI` is set
but core cannot provide `createEngine` + `serve`, the prerequisite test fails
with the commands above instead of reporting a fake pass. The suite creates
isolated state/work directories and cleans up the socket, daemon and temp dirs.

## Optional: core contract without a built CLI

`bun run pack:check` also installs the core tarball alone and runs
`examples/core.ts` using a local adapter and strategy. Separate fixtures
test the CLI alone and the CLI with only OpenCode and the workflow strategy.

The core suite imports the workspace package by name and uses a deterministic
in-process adapter and strategy:

```sh
AGENTFLOW_CORE=1 bun test test/e2e/core.test.ts
```

It expects the workspace core package to export `createEngine` with the
documented `start`, `append`, `status`, `events`, `output`, `seal`, and `close`
methods, an array of profiles and a `defaultProfile`. Agent `cwd` uses a
separate temporary work directory from the engine state directory, and the run
is sealed after append before terminal status is asserted. If `AGENTFLOW_CORE`
is unset, the suite is skipped. If it is set to `1` but the package cannot be
imported, the test fails with an actionable message instead of silently passing.

## Expected fixture facade

The fixtures export a default async function and receive a client facade with:

```text
start(request) -> run snapshot with id
append(runId, { waves }) -> run snapshot
status(runId) -> run snapshot
waitWave(runId, waveId) -> wave
seal(runId) -> run snapshot
attach(runId, { after? }) -> { run, events, cursor } (optional for the real CLI)
output(runId, artifactId) -> artifact value
```

`output` must write only the selected artifact to stdout. Diagnostics belong on
stderr. A JSON artifact is therefore parseable directly from stdout.

## Keep it deterministic

- No live model, adapter network call, installer, Git remote operation, or
  global credential/config access is used.
- The fake runtime derives IDs, event sequence numbers, and timestamps from a
  state counter. No wall-clock assertions are made.
- Temp state directories are removed in `finally` blocks.
