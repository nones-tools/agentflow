# `@nones/agentflow`

![AgentFlow CLI by Nones Tools](https://raw.githubusercontent.com/nones-tools/agentflow/main/assets/brand/banner-agentflow-cli.png)

AgentFlow's local control plane CLI. Run a trusted Bun TypeScript or JavaScript
file against a local daemon, inspect runs, stream events, work with declared
artifacts, and operate a local Beads board.

Install only the providers, strategies and modules the project needs. For a
custom CLI or application, use `@nones/agentflow-core` directly.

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

Install the pieces this project uses.

```sh
bun add -D @nones/agentflow @nones/agentflow-opencode @nones/agentflow-strategy-workflow
agentflow init --format ts
```

Register the provider and strategy in the project's `agentflow.ts`.

```ts
import { defineConfig } from "@nones/agentflow";
import { createOpenCodeAdapter } from "@nones/agentflow-opencode";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

export default defineConfig({
  providers: [createOpenCodeAdapter()],
  strategies: [workflowStrategy],
  defaultProfile: "local",
  profiles: {
    local: {
      adapter: "opencode",
      endpoint: "http://127.0.0.1:4096",
      model: "opencode-go/deepseek-v4.1-flash",
    },
  },
});
```

Use a model your local service exposes. When the service requires credentials,
configure the adapter with an explicit credential resolver and use a reference
in the profile. Review the config and trust it before starting the daemon.

```sh
agentflow config trust ./agentflow.ts
agentflow models --all
agentflow serve
```

In a second terminal run `agentflow run workflow.ts`. The starter imports the
strategy it needs and passes it to `flow.start({ strategy: workflowStrategy, input })`.
The daemon executes the registered instance and receives only its ID and the
serializable input over the socket.

## Commands

Data commands write deterministic JSON to stdout; diagnostics and errors go to
stderr. `--help` works without loading config or connecting to a daemon.

| Command                                   | Purpose                                                                 |
| ----------------------------------------- | ----------------------------------------------------------------------- |
| `agentflow serve`                         | Start core with the explicitly registered providers and strategies.     |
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

Store authentication references in local profile settings and give your
adapter a `resolveCredential` callback when creating it. For example,

```ts
const provider = createOpenCodeAdapter({
  resolveCredential: (ref) =>
    ref === "env:OPENCODE_AUTHORIZATION"
      ? Bun.env.OPENCODE_AUTHORIZATION
      : undefined,
});
```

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

Keep credentials out of configs, scripts and logs. `providers`
prints endpoints, models and quota settings but not `settings` or credential
references.

## Programmatic composition

The `./server` subpath starts the same daemon without the CLI command:

```ts
import { startServer } from "@nones/agentflow/server";

const handle = await startServer({
  configPath: "./agentflow.ts",
});

console.error(`listening on ${handle.socketPath}`);
await handle.close();
```

Pass trusted opt-in modules with `modules`, for example the Beads module:

```ts
import { createBeadsModule } from "@nones/agentflow-beads";
import { startServer } from "@nones/agentflow/server";

const handle = await startServer({
  configPath: "./agentflow.ts",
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

## Chat channels

Run the same channel name from two shells in the same project. Give each chat
its own address. AgentFlow opens the local channel from the project config and
state directory, so no workflow daemon or custom socket path is needed.

```bash
agentflow connect review --as codex --to claude --message 'Can you review the config?' --json
agentflow connect review --as claude --receive --after 0 --wait 30000 --json
agentflow connect review --as claude --to codex --message 'Yes, I have the assignment.' --json
```

For subsequent receives, pass the previous response cursor as `--after`. Leave
out `--to` to send to every other participant in the channel. Chats in different
checkouts can pass the same absolute `--project` path to join one channel.
To read and write
continuously in a terminal, run `agentflow connect review --as claude`, then
type a message or prefix it with `@codex` to address one peer. Use `--stdio`
for a newline-delimited JSON session. Write `{"type":"send","to":"codex","message":"Ready"}`
on stdin, then read the receipt and incoming messages on stdout.

Channels deliver data to peers reading them. The connected chat decides how
to handle each message. Use `agentflow send <run-id> <agent-id>` for a native
provider session managed by a workflow.

## Board command

`agentflow board` uses `@nones/agentflow-beads` installed in the target project.
It operates an existing local board without registering a daemon module.

```sh
agentflow board ready --cwd ~/projects/my-repo
agentflow board show af-123 --cwd ~/projects/my-repo
agentflow board linked --run run_123 --agent reviewer --cwd ~/projects/my-repo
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
