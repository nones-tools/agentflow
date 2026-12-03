# Dynamic workflows

Register `shellStrategy` and the command handlers you need in trusted server
configuration. Use `shellStrategy` for one command or `shellStep` with
`workflowStrategy` to place a command in a wave alongside agents. A run with
only registered command steps can use a server without a model provider.

```ts
import { defineConfig } from "@nones/agentflow";
import {
  createShellHandler,
  shellStrategy,
} from "@nones/agentflow-strategy-shell";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

export default defineConfig({
  strategies: [workflowStrategy, shellStrategy],
  handlers: [
    createShellHandler({
      name: "check.version",
      argv: [process.execPath, "--version"],
    }),
  ],
});
```

The plan selects registered commands by name. Define argv, the working
directory and any environment overrides in trusted configuration. Treat
provider output as data. Use it to select a registered handler or to build
an agent's prompt.

## Pass data and reserve work

Wait for the producing wave with `flow.waitWave(runId, waveId)`. Its agents
expose `result`, and its command steps expose `data` with stdout, stderr
and exit code. Declare `dependsOn` on a trusted handler step to receive the
named step results in its handler's `upstream` map. Set `stdin: "upstream"`
on a shell handler to send those results to the command as JSON keyed by
`waveId/stepId`.

Declare `{ id: "next", agents: [], hole: true }` to reserve a wave. An open
hole holds later waves and survives a restart. Fill it using the same wave
ID in `flow.append(runId, { waves, scripts, gates })`. Omit `hole` in the
append. Passing the wave with an empty agent list and no steps closes the
hole when the branch is unnecessary. Resolve outstanding holes before
sealing the run.

See the [dynamic steps example](../examples/dynamic-steps.ts) and its
[server configuration](../examples/shell.config.ts).

## Parallel runs and boards

Start independent operations with `Promise.all` in a trusted script. Each
branch can start its own workflow or Goal, pick a profile, attach subagents to
waves and await its own results. Return the array from the default export to
write one JSON array to stdout. AgentFlow schedules independent agents of one
wave concurrently, subject to quota and the wave's dependency barriers.

Create one local Beads SDK board per repository with
`createBoard({ cwd })` and associate each board with the branches that use
it. The [parallel operations example](../examples/parallel-operations.ts)
accepts `AGENTFLOW_FIRST_BOARD` and `AGENTFLOW_SECOND_BOARD` as optional
repository paths. It queries each selected board independently and returns an
array with one item per branch. For agents that need `beads.*` operations,
the opt-in Beads module remains scoped to its configured repository.

## Operation logs and service addresses

```sh
agentflow serve --isolate --compact --config ./examples/shell.config.ts
agentflow --socket "$socket" --state-dir "$state" run examples/parallel-operations.ts --service-info
agentflow --socket "$socket" --state-dir "$state" logs "$invocation_id" --json
agentflow --socket "$socket" --state-dir "$state" logs "$attempt_id" --json
agentflow-ui --port 0 --json
```

Read `socketPath` and `stateDir` from the daemon's startup record on stdout.
Use those values with any command that targets that daemon. Each isolated
daemon has its own Unix socket and persistent state under
`~/configs/nones/agentflow/instances` by default. Restart it by passing the
same `--socket` and `--state-dir` to `agentflow serve`. Web UI can ask the
OS for an available loopback TCP port with `--port 0`.

`--service-info` adds invocation and run IDs to the result of a script and
preserves those IDs if the script fails. A failed invocation returns a JSON
error code and exits with a nonzero status.
Use `agentflow logs` with the invocation ID for an entire script, or with a
step's attempt ID for one operation. Use `--debug` for structured diagnostics
on stderr. It reports the invocation ID when execution begins, so you can
query logs while the script is still running.
