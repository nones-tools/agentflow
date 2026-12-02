# `@nones/agentflow`

![AgentFlow CLI by Nones Tools](https://raw.githubusercontent.com/nones-tools/agentflow/main/assets/brand/banner-agentflow-cli.png)

AgentFlow's local control plane CLI. Run a trusted Bun TypeScript or JavaScript
file against a local daemon, inspect runs, stream events, work with declared
artifacts, and operate a local Beads board.

AgentFlow is local-only: the CLI talks to the core daemon over a Unix socket,
and the daemon talks to a loopback OpenCode endpoint.

## Install

```sh
bun add --global @nones/agentflow
agentflow --help
```

Install it in a project when scripts import `FlowFacade` for types or when you
compose the server programmatically:

```sh
bun add --dev @nones/agentflow
```

Bun 1.4.5 or newer is required. Bun executes the published TypeScript entry
point directly; no separate build step is needed.

## Quick start

Initialize the project and its agent instructions with `agentflow init`.
Run `agentflow init --help` to choose a configuration format or preview files.
See the [agent guide](https://github.com/nones-tools/agentflow/blob/main/docs/agents.md) for the next steps.

You can also write `agentflow.json` in your project manually:

```json
{
  "defaultProfile": "local",
  "profiles": {
    "local": {
      "adapter": "opencode",
      "endpoint": "http://127.0.0.1:4096",
      "model": "provider/model",
      "quotaGroup": "local",
      "maxConcurrent": 2,
      "initialConcurrent": 1,
      "startsPerSecond": 1
    }
  }
}
```

Use the loopback address and model exposed by your local OpenCode service. If
that service requires authentication, add an `auth` reference (see
[Authentication](#authentication)).

Start the daemon in one terminal:

```sh
agentflow serve --config agentflow.config.json
```

Create `review.ts` in another terminal:

```ts
import type { FlowFacade } from "@nones/agentflow";

export default async function (flow: FlowFacade) {
  const run = await flow.start({
    strategy: "workflow",
    input: {
      waves: [
        {
          id: "review",
          agents: [
            {
              id: "reader",
              prompt: "Read README.md and list the public commands.",
              cwd: process.cwd(),
            },
          ],
        },
      ],
    },
  });

  const runId = run.id ?? run.runId;
  if (!runId) throw new Error("Missing run ID");
  await flow.waitWave(runId, "review");
  await flow.seal(runId);
  return flow.status(runId);
}
```

Run it:

```sh
agentflow run ./review.ts --config agentflow.config.json
```

JavaScript scripts work the same way. The file must have a `.ts`, `.js`,
`.mjs`, `.cjs`, `.mts` or `.cts` extension and default-export a function that
receives the flow facade:

```js
// review.js
export default async function (flow) {
  const run = await flow.start({
    strategy: "agent",
    input: {
      agent: {
        id: "reader",
        prompt: "Summarize README.md without editing files.",
        cwd: process.cwd(),
      },
    },
  });

  await flow.waitWave(run.id);
  await flow.seal(run.id);
  return flow.status(run.id);
}
```

```sh
agentflow run ./review.js --config agentflow.config.json
```

Scripts are imported only in the CLI process, never by the daemon. A
non-`undefined` return value is printed as JSON. Closing the CLI does not cancel
work already admitted by the daemon.

## Commands

Data commands write deterministic JSON to stdout; diagnostics and errors go to
stderr. `--help` works without loading config or connecting to a daemon.

| Command                                   | Purpose                                                                 |
| ----------------------------------------- | ----------------------------------------------------------------------- |
| `agentflow serve`                         | Start the local core daemon with OpenCode and the built-in strategies.  |
| `agentflow run <file.ts\|file.js>`        | Load a trusted script and call its default export with the flow facade. |
| `agentflow runs`                          | List known runs.                                                        |
| `agentflow status <run-id>`               | Print one run snapshot.                                                 |
| `agentflow watch <run-id>`                | Stream run events as newline-delimited JSON.                            |
| `agentflow attach <run-id> [agent-id]`    | Watch one agent, optionally sending stdin lines interactively.          |
| `agentflow append <run-id>`               | Atomically append waves from JSON or a file.                            |
| `agentflow send <run-id> <agent-id>`      | Send a message to an existing session.                                  |
| `agentflow seal <run-id>`                 | Stop admitting new work and wait for admitted work.                     |
| `agentflow cancel <run-id>`               | Request cancellation.                                                   |
| `agentflow resume <run-id> <agent-id>`    | Resume a paused or blocked agent, optionally with feedback.             |
| `agentflow providers`                     | List configured profiles without secrets.                               |
| `agentflow doctor`                        | Check config, socket, state and provider health.                        |
| `agentflow limits`                        | Show shared quota state.                                                |
| `agentflow board <subcommand>`            | Operate a local Beads board through `createBoard`.                      |
| `agentflow output <run-id> <artifact-id>` | Write a declared artifact to stdout or `--to <path>`.                   |

Global options include `--config`, `--profile`, `--socket`, `--state-dir`,
`--json`, `--compact`, `--quiet`, `--help` and `--version`. Run
`agentflow help <command>` for command-specific options.

The table above lists the commands this build wires. Inspect, logs, config
trust, named runs, run-level stop/continue, daemon shutdown/restart, and the
`skill` / `update` commands are specified in
[the workflow operations guide](https://github.com/nones-tools/agentflow/blob/main/docs/workflow-operations.md).
A command is documented as available here only once `agentflow <command>
--help` accepts it. The built-in skill installer that will back
`agentflow skill install` already exists and is tested in this package, but it
is not yet exposed as a command.

Exit codes: `0` success, `1` runtime failure, `2` usage or config error, `3` not
found, `4` timeout, `5` provider or doctor failure.

## Flow facade

`run` passes a client-side facade over core's local RPC client:

| Method                                                  | Purpose                                                    |
| ------------------------------------------------------- | ---------------------------------------------------------- |
| `start({ strategy, input, profile? })`                  | Start a run. The CLI default profile is used when omitted. |
| `waitWave(runId, waveId?, { timeoutMs?, pollMs? })`     | Poll until a wave or the whole run is terminal.            |
| `append(runId, wavesOrPlan)`                            | Append waves atomically.                                   |
| `status(runId)`                                         | Read a run snapshot.                                       |
| `send(runId, agentId, promptOrOptions)`                 | Send a message; delivery defaults to `queue`.              |
| `seal(runId)`, `cancel(runId)`                          | Seal or cancel a run.                                      |
| `resume(runId, agentId, { prompt? })`                   | Resume a paused agent.                                     |
| `events(runId, { after?, agentId?, waitMs? })`          | Read events by cursor.                                     |
| `runs()`, `limits()`                                    | List runs or read quota state.                             |
| `output(runId, artifactId, { to?, stdout?, compact? })` | Fetch or emit a declared artifact.                         |

A `waitWave` timeout throws with code `TIMEOUT` and exits with code `4`.

## Authentication

OpenCode authentication is supplied only as a reference in local profile
settings. The CLI resolves explicit `env:NAME`, `$NAME` or bare environment
variable references from its own environment and passes the value to the
provider. It never reads OpenCode auth stores, token files or environment
variables on the provider's behalf, and never prints the resolved value.

Bearer token reference:

```json
{
  "auth": { "type": "bearer", "ref": "env:OPENCODE_TOKEN" }
}
```

A complete `Authorization` header value from a named environment variable:

```json
{
  "auth": {
    "type": "header",
    "name": "Authorization",
    "ref": "env:OPENCODE_AUTHORIZATION"
  }
}
```

Keep credentials out of `agentflow.config.json`, scripts and logs. `providers`
prints endpoints, models and quota settings but not `settings` or credential
references.

## Programmatic composition

The `./server` subpath starts the same daemon without the CLI command:

```ts
import { startServer } from "@nones/agentflow/server";

const handle = await startServer({
  configPath: "./agentflow.config.json",
});

console.error(`listening on ${handle.socketPath}`);
await handle.close();
```

Pass trusted opt-in modules with `modules`, for example the Beads module:

```ts
import { createBeadsModule } from "@nones/agentflow-beads";
import { startServer } from "@nones/agentflow/server";

const handle = await startServer({
  configPath: "./agentflow.config.json",
  modules: [
    createBeadsModule({
      cwd: "/path/to/beads-repository",
      // read-only unless write: true is explicitly passed
    }),
  ],
});
```

The package root also exports `runCli`, `createFlow`, config helpers, the flow
types and artifact helpers for embedding the CLI behavior in your own tooling.

## Board command

`agentflow board` is separate from the daemon and config loader. It operates one
existing local Beads repository and never initializes Beads implicitly:

```sh
agentflow board ready --cwd ~/projects/my-repo
agentflow board show af-123 --cwd ~/projects/my-repo
agentflow board claim af-123 --run run-123 --agent planner
agentflow board close af-123 --reason "verified" --evidence "bun test passed"
```

`claim` requires `--run` and stores the issue-to-run association in the
repository's own `.beads/agentflow/` directory. See
[`@nones/agentflow-beads`](https://github.com/nones-tools/agentflow/tree/main/modules/beads)
for the board and opt-in agent module APIs.

## Documentation and examples

- [Examples](https://github.com/nones-tools/agentflow/tree/main/examples) —
  agent, workflow, goal, JavaScript and server bootstrap scripts.
- [Core contracts](https://github.com/nones-tools/agentflow/blob/main/docs/contracts.md)
- [Opt-in modules](https://github.com/nones-tools/agentflow/blob/main/docs/modules.md)
- [Repository README](https://github.com/nones-tools/agentflow/blob/main/README.md)
- [Issues](https://github.com/nones-tools/agentflow/issues)

## License

MIT. See [LICENSE](https://github.com/nones-tools/agentflow/blob/main/LICENSE).
