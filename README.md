# AgentFlow

![AgentFlow by Nones Tools](assets/brand/banner-agentflow.png)

AgentFlow is a local Bun/TypeScript control plane for running validated
multi-agent plans against a local provider adapter. The npm package
`@nones/agentflow` provides the `agentflow` command.

For your own CLI or application, install just `@nones/agentflow-core`. It
exposes the runtime and integration contracts. Supply your own adapters and
strategies or add only the published extensions your application needs.
[Run the core-only example](examples/core.ts).

The CLI installs core and the command parser. The other workspaces are opt-in
npm packages. They share one release version. See
[docs/release.md](docs/release.md) for package verification and publication.

| Workspace                                                  | Responsibility                                                                           |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `apps/core` (`@nones/agentflow-core`)                      | contracts, persistence, scheduler, quotas, local socket server/client, strategy registry |
| `apps/cli` (`@nones/agentflow`)                            | trusted TS/JS script loader, config, provider/strategy composition, CLI                  |
| `apps/web-ui` (`@nones/agentflow-ui`)                      | opt-in local web console, presentation layouts and harness integrations                  |
| `strategy/agent` (`@nones/agentflow-strategy-agent`)       | single-agent strategy and `agent()` helper                                               |
| `strategy/workflow` (`@nones/agentflow-strategy-workflow`) | wave-based workflow strategy                                                             |
| `strategy/goal` (`@nones/agentflow-strategy-goal`)         | same-session goal strategy                                                               |
| `strategy/shell` (`@nones/agentflow-strategy-shell`)       | local subprocess steps and a standalone shell strategy                                   |
| `providers/opencode` (`@nones/agentflow-opencode`)         | OpenCode local service/profile adapter                                                   |
| `providers/codex` (`@nones/agentflow-codex`)               | Codex CLI and app-server adapter                                                         |
| `modules/beads` (`@nones/agentflow-beads`)                 | local Beads board integration and optional AgentFlow server module                       |

The root `package.json` declares the workspace globs (`apps/*`, `strategy/*`,
`providers/*`, `modules/*`) and the Bun version. The CLI uses Commander for
argument parsing.

## Documentation

- [Agent and project guide](docs/agents.md)
- [docs/contracts.md](docs/contracts.md) — plan, strategy, provider and client contracts.
- [Web UI](docs/web-ui.md) — optional browser console, presentation configuration and harness modules.
- [docs/workflow-operations.md](docs/workflow-operations.md) — inspect, logs, lifecycle, config trust and updates.
- [Dynamic shell workflows](docs/dynamic-workflows.md) — shell steps, holes, parallel operations and multiple boards.
- [docs/specs/workflow-operations](docs/specs/workflow-operations/README.md) — normative specs behind the operations guide.
- [docs/modules.md](docs/modules.md) — opt-in server module interface and boundaries.
- [docs/release.md](docs/release.md) — batch verification, dry-runs and the release workflow.
- [test/README.md](test/README.md) — the offline, deterministic test harness.
- [skills/README.md](skills/README.md) — installable agent instructions for workflows, Beads and custom modules.
- Package READMEs: [core](apps/core/README.md), [CLI](apps/cli/README.md), [Web UI](apps/web-ui/README.md), [OpenCode provider](providers/opencode/README.md), [Codex provider](providers/codex/README.md), [agent strategy](strategy/agent/README.md), [workflow strategy](strategy/workflow/README.md), [goal strategy](strategy/goal/README.md), [Beads module](modules/beads/README.md).
- [CONTRIBUTING.md](CONTRIBUTING.md) — development setup, contribution paths and test-data rules.

Bun development from the repository root:

```sh
bun install --frozen-lockfile
bun apps/cli/src/main.ts --help
bun run verify
```

The repository ships source only. `bun run build` writes generated output under
`.tmp/`, and release tarballs are produced by `pack:check` or `release:dry-run`;
neither is tracked in Git. `verify` checks formatting, source imports, types,
workspace builds, tests and installation from packaged artifacts. Bun executes
the installed `agentflow` command from the packaged `src/main.ts` source. See
[docs/release.md](docs/release.md) for a batch dry-run.

## Install

Install the CLI globally with Bun:

```sh
bun add --global @nones/agentflow
agentflow --version
```

The version printed by `agentflow --version` is the installed package version;
compare it with npm before relying on a change that only exists in this
checkout.

For project scripts, add the packages they import directly. For example,
`bun add @nones/agentflow @nones/agentflow-beads` installs the server bootstrap
and Beads module used by the module example below. Keep the packages your
project uses on the same AgentFlow version.

Do not install the private workspace root. Use the Bun workspace for
development and the published packages for consumers.

Use the [AgentFlow skills](skills/README.md) to teach your agent to run a
workflow, use the Beads board, or write a custom module. Skills are installed
per user (or per project); copy the directory your agent expects. Public API
changes must update the affected skills in the same change.

Operating long-lived runs — inspection, logs, config trust, stop/resume,
daemon shutdown and restart, and package-level skill install/update commands —
is described in [docs/workflow-operations.md](docs/workflow-operations.md).
The commands introduced there that are not in the table under
[Commands](#commands) below are still being wired; treat them as proposed until
`agentflow <command> --help` on your installed version lists them.

## Local model

```
script (trusted TS/JS) --import--> CLI process --socket--> local core daemon
                                                          |
                                     strategies <---------+---------> provider adapter
```

- Scripts are evaluated only in the CLI process. The daemon never evaluates a
  user script.
- The CLI talks to the daemon through core's JSON RPC client. It does not start
  an in-process engine for script commands.
- State, event cursors, quotas, receipts and artifact declarations live in one
  owner-only state directory. One daemon owns a state directory.
- Closing a CLI connection never cancels admitted work.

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

## Configuration

`--config <path>` (or `$AGENTFLOW_CONFIG`) selects a file, which replaces the
project layer. Otherwise the CLI checks, in order:

1. The global `$AGENTFLOW_HOME/config/agentflow.json`, `.ts` or `.js`, defaulting
   to `~/configs/nones/agentflow/config/`; the former
   `$XDG_CONFIG_HOME/agentflow/config.json` or `~/.config/agentflow/config.json`
   is used only as a legacy fallback.
2. The single `agentflow.json`, `agentflow.ts` or `agentflow.js` in the
   directory the CLI was invoked from, keeping `./agentflow.config.json` as an
   alias when no canonical file exists. Ancestor directories are not searched.

Auto-discovered JSON is data. Executable `.ts`/`.js` configs run only after
`agentflow config trust [path]` records a grant for their current contents; the
hash covers static local imports inside the config directory. An explicit
`--config` authorizes that file for the invocation.

A missing explicitly selected file is a configuration error. A missing default
file yields an empty profile set (useful for `providers`, `doctor`, or
`--help`).

### Profiles

```json
{
  "defaultProfile": "local",
  "profiles": {
    "local": {
      "adapter": "opencode",
      "endpoint": "http://127.0.0.1:4096",
      "model": "provider/default-model",
      "settings": {},
      "quotaGroup": "shared",
      "maxConcurrent": 2,
      "initialConcurrent": 1,
      "startsPerSecond": 1
    }
  }
}
```

- `adapter` is the ID of an explicitly registered provider adapter. Different
  profile IDs can select the same adapter and use different OpenCode
  configurations. A single run may not mix adapters.
- `endpoint` is normalized into `settings.endpoint` for the provider. It may be
  a plain string, an `env:NAME`/`$NAME` reference, or
  `{ "env": "NAME", "fallback": "value" }`.
- `settings` is passed through to the adapter. Only references belong here; the
  CLI never reads credential stores or auth databases.
- `auth` is a non-inlined provider authentication reference. It is copied to
  `settings.auth` and handed to the provider adapter. Configure its credential resolver
  when using a reference.
- `model`, `quotaGroup`, `maxConcurrent`, `initialConcurrent` and
  `startsPerSecond` are copied into core's profile shape.
- `defaultProfile` may be a profile ID, an environment reference, or
  `{ "env": "NAME", "fallback": "profile-id" }`. `--profile` overrides it, then
  `$AGENTFLOW_PROFILE`, then the config reference, then the only configured
  profile (if exactly one exists).

`providers` prints profile IDs, adapter IDs, resolved non-secret endpoint
origins, models and quota settings. It intentionally does not print `settings`
or any credential reference value.

### Socket and state

Resolution order:

- socket: `--socket`, `$AGENTFLOW_SOCKET`, `server.socket`, top-level `socket`,
  then `<stateDir>/runtime/agentflow.sock`, falling back to a short
  owner-private directory when the state root is too long for a Unix socket
- state directory: `--state-dir`, `$AGENTFLOW_STATE_DIR`, `server.stateDir`,
  top-level `stateDir`, then `$AGENTFLOW_HOME` or
  `~/configs/nones/agentflow`

`~` is expanded. The socket must be a short Unix-domain path; the CLI rejects
paths over 100 bytes. No TCP listener is created by AgentFlow.

## Commands

All data commands write deterministic JSON to stdout (`--compact` produces one
line). Diagnostics and errors go to stderr. `--help` works before config is
loaded and before any connection is attempted.

| Command                         | Purpose                                                                  |
| ------------------------------- | ------------------------------------------------------------------------ |
| `serve`                         | start core with the explicitly registered extensions on the local socket |
| `run <file.ts\|file.js>`        | load a trusted script and call its default export with the flow facade   |
| `runs`                          | list known runs                                                          |
| `status <run-id>`               | show one run snapshot                                                    |
| `watch <run-id>`                | stream events as newline-delimited JSON                                  |
| `attach <run-id> [agent-id]`    | watch an agent's event stream, optionally send lines interactively       |
| `connect [channel] --as <id>`   | exchange live messages with other local chats in the same project        |
| `append <run-id>`               | atomically append waves from JSON or a file                              |
| `send <run-id> <agent-id>`      | deliver a message to an existing native session                          |
| `seal <run-id>`                 | stop accepting new work and wait for admitted work                       |
| `cancel <run-id>`               | request cancellation                                                     |
| `resume <run-id> <agent-id>`    | resume a paused/blocked agent, optionally with feedback                  |
| `providers`                     | list configured profiles without secrets                                 |
| `doctor`                        | check config, socket, state and provider health                          |
| `limits`                        | show shared quota state                                                  |
| `board`                         | operate the local Beads board through `createBoard`                      |
| `output <run-id> <artifact-id>` | write the selected declared artifact to stdout or `--to`                 |

Global options accepted by every command:

```
--config <path>      JSON config file
--profile <id>       default profile override
--socket <path>      local Unix socket
--state-dir <path>   local state directory
--json               accepted for scripts; data output is JSON by default
--compact            compact JSON for data commands
--quiet              suppress non-error diagnostics
-h, --help           help for the command
-V, --version        CLI version
```

### `serve`

```sh
agentflow serve [--config <path>] [--profile <id>] [--socket <path>] [--state-dir <path>]
```

The CLI resolves the default profile and passes the explicitly registered
adapters and strategies to core `serve`. Core `serve` composes and owns its engine; the CLI never creates a
second engine. The CLI passes core's required `Profile[]` (sorted by profile
ID), waits for `serve` to resolve after the socket is listening, and only then
writes the readiness diagnostic to stderr. The returned `ServeHandle` is owned
by the CLI: SIGINT/SIGTERM close it before exit. stdout is reserved for future
machine-readable startup output.

### `run`

```sh
agentflow run examples/workflow.ts [--config <path>] [--profile <id>]
```

The file must exist and have a `.ts`, `.js`, `.mjs`, `.cjs`, `.mts` or `.cts`
extension. Its default export must be an async (or sync) function:

```ts
import type { FlowFacade } from "@nones/agentflow";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

export default async function (flow: FlowFacade) {
  const run = await flow.start({
    strategy: workflowStrategy,
    input: {/* RunPlan */},
  });
  await flow.waitWave(run.id, "wave-1");
  await flow.seal(run.id);
}
```

The script is imported by Bun in the CLI process; it is never sent to the
daemon. A non-`undefined` return value is printed as JSON. Thrown errors produce
a nonzero exit code. Closing the CLI does not cancel work already admitted.

### Flow facade

`flow` is a thin client-side proxy over core's `createClient`:

| Method                                                                                               | Shape                                                                                                            |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `start(request)`                                                                                     | `{ id?, strategy, input, profile? }`; injects the CLI default profile when omitted                               |
| `waitWave(runId, waveId?, options?)`                                                                 | polls status until the wave (or whole run) is terminal; `options.timeoutMs`, `options.pollMs`                    |
| `append(runId, wavesOrPlan)`                                                                         | array of waves or `{ waves }`                                                                                    |
| `status(runId)`                                                                                      | run snapshot                                                                                                     |
| `send(runId, agentId, promptOrOptions)`                                                              | defaults to queue delivery; accepts `{ prompt, delivery, messageId, fromRun }`                                   |
| `seal(runId)`                                                                                        | run snapshot                                                                                                     |
| `output(runId, artifactId, options?)`                                                                | fetch an artifact; with `options.to` write it, with `options.stdout` emit it, otherwise return `{ type, value }` |
| `cancel(runId)`, `resume(runId, agentId, options?)`, `events(runId, options?)`, `runs()`, `limits()` | direct client mirrors                                                                                            |

`waitWave` understands run snapshots with a `waves` array/map and wave
`status`/`state` fields. Terminal success values are `completed`, `succeeded`,
`done`, `success` and `passed`; failure values include `failed`, `error`,
`blocked`, `cancelled`, `interrupted` and `skipped`. A timeout throws an error
with code `TIMEOUT` (CLI exit code 4). An unsealed empty queue (`idle`) is not
terminal.

### `watch` and `attach`

```sh
agentflow watch <run-id> [--after <seq>] [--agent <agent-id>] [--once] [--timeout <ms>] [--interval <ms>]
agentflow attach <run-id> [agent-id] [--agent <agent-id>] [--interactive] [--delivery steer|queue] [--after <seq>] [--once] [--timeout <ms>]
```

`watch` follows events until the run reaches a terminal state, or exits after
one fetch with `--once`. Each event is one JSON object per line, ordered by the
monotonic `seq` cursor. `--after` starts at an exclusive cursor; `--agent`
filters by agent ID. `attach` is `watch` scoped to one agent. With
`--interactive` and a TTY, each non-empty stdin line is sent to that agent; send
receipts are written to stderr so the event stream on stdout stays clean.

### `append`

```sh
agentflow append <run-id> --json '{"waves":[...]}'
agentflow append <run-id> --file waves.json
agentflow append <run-id> --plan waves.json --wait
```

`--json` accepts a JSON string. `--file`, `--plan` and a second positional
accept a file path (`-` means stdin). The payload may be an array of waves, a
`{ "waves": [...] }` object, or a single wave with an `agents` array. Appending
is one atomic core operation; completed waves stay immutable. `--wait` waits
for each appended wave to become terminal before printing the final snapshot.

### `send`, `seal`, `cancel`, `resume`

```sh
agentflow send <run-id> <agent-id> (--message <text> | --prompt <text> | --stdin) [--delivery queue|steer] [--from-run <id>] [--message-id <id>]
agentflow seal <run-id>
agentflow cancel <run-id>
agentflow resume <run-id> <agent-id> [--message "operator feedback"]
```

`send` defaults to `queue`; request `steer` explicitly. Unsupported steer must
surface as a clear capability error from core/provider. `--message-id` is
accepted for deterministic integrations. A message must name an explicit
destination agent; the optional source run is recorded.

### `providers`, `doctor`, `limits`

```sh
agentflow providers
agentflow doctor [--no-provider] [--require-server]
agentflow limits [--group <id>]
```

- `providers` is config-only and never connects or prints secrets.
- `doctor` checks config, profile resolution, socket reachability, state
  directory presence and (unless `--no-provider`) adapter `doctor(profile)`.
  Warnings do not fail; a failed check exits 5. `--require-server` turns an
  unreachable socket into a failure.
- `limits` calls core and prints shared quota state. `--group` filters when the
  result exposes a `groups` array or object.

### `output`

```sh
agentflow output <run-id> <artifact-id> [--to <path>] [--compact]
```

Artifact routing follows the contract:

- `json`: pretty JSON plus a trailing newline (`--compact` removes indentation)
- `text`: exact text bytes, no added newline
- `file`: exact file bytes; if core returns a path, the CLI reads that
  core-approved path; if core returns `content`, that content is used

Status, progress and write diagnostics never go to stdout. With `--to`, the
artifact is written to the explicit operator destination and stdout stays
empty. Without `--to`, stdout contains only the selected artifact. Core owns
declared-artifact path validation, traversal/symlink-escape rejection and
required/schema checks; the CLI does not weaken them.

For OpenCode, declare the artifact IDs in the run plan and instruct the agent
to return one JSON object such as `{"artifacts":{"report":{"findings":[]}}}`.
The adapter passes those values to core for declaration and schema checks.
Optional outputs can be supplied by a later wave before the run is sealed.

## Board command

`board` is intentionally separate from the daemon and the config loader. It
scopes every invocation to one selected local repository and never initializes
Beads implicitly.

```sh
agentflow board ready [--cwd <repo>] [--limit <n>]
agentflow board show <task-id> [--cwd <repo>]
agentflow board linked --run <run-id> [--agent <id>] [--cwd <repo>] [--limit <n>]
agentflow board claim <task-id> --run <run-id> [--agent <agent-id>]
agentflow board status <task-id> --state <open|in_progress|blocked|deferred>
agentflow board close <task-id> --reason <text> [--evidence <text>]
agentflow board unblock <task-id> --dependency <name> --reason <text>
```

The CLI imports the typed `createBoard({ cwd, exec? })` from
`@nones/agentflow-beads`. Its contract is:

```ts
createBoard({ cwd, exec? }): {
  ready(): Promise<BoardIssue[]>;
  show(id: string): Promise<BoardIssue>;
  claim(id: string): Promise<BoardIssue>;
  status(id: string, status: "open" | "in_progress" | "blocked" | "deferred"): Promise<BoardIssue>;
  close(id: string, request: { reason: string; evidence?: string }): Promise<BoardIssue>;
  unblock(id: string, dependencyId: string, request: { reason: string }): Promise<BoardIssue>;
}
```

The CLI checks that the selected directory exists and contains `.beads` before
using the board, uses fixed argv and JSON (the module's concern), and
prints the module result as JSON. `--limit` is applied after `ready()`.
`--evidence` is a text string appended by the board module to the close reason.
`claim` requires `--run` and accepts an optional `--agent`; the CLI validates
the Beads -> run/agent association and persists it atomically below the selected
repository at `.beads/agentflow/<encoded-issue>.json` (owner-only), without writing to
the Beads database. `show` reports the stored linkage when present. The board
module itself remains the authority for the atomic claim, fixed `bd` argv,
workspace checks, and dependency verification. The CLI never performs remote
synchronization or shell interpolation. Removing a dependency always requires a
reason.

## Opt-in server modules

Modules are off by default. Core imports no concrete module and the CLI `serve`
command enables none. A trusted programmatic bootstrap can pass
`modules: AgentFlowModule[]` to `startServer()` or `serve()`. With no module:

- no module instructions or permissions are attached to a session;
- no action reply is intercepted, so ordinary text and artifacts are unchanged;
- no module tools, events or prompt overhead exist.

Modules must have unique lowercase ids and globally unique exact operation names
namespaced by the module id. Disabled or duplicate registries are rejected at
startup. See [docs/modules.md](docs/modules.md) for the interface and boundary.

The separately installed Beads module is `@nones/agentflow-beads`. It is read-only unless the
trusted caller opts in to writes:

```ts
import { createBeadsModule } from "@nones/agentflow-beads";
import { startServer } from "@nones/agentflow/server";

const handle = await startServer({
  modules: [
    createBeadsModule({
      cwd: "/path/to/beads-repository",
      write: true, // opt-in; read-only is the default
      maxReady: 20,
    }),
  ],
  // moduleCallLimit: 12, // optional explicit cap; omitted means unlimited
});
```

`examples/server.ts` shows the same optional wiring from a small script.
`agentflow board ...` remains the human/operator CLI and works without enabling
the agent module.

An enabled module supplies short session-only instructions plus native
permission entries. The Beads module denies common direct `bd` forms and
`agentflow board` shell forms, and scoped `.beads` read/edit paths. This is a
provider permission guard, not an OS sandbox or a claim that every bypass is
impossible. AgentFlow's own board operations still use the existing fixed argv,
`bd --sandbox`, file-only Git protocol, canonical workspace checks and bounded
output.

### Action protocol

The model requests one registered operation by replying with exactly one JSON
object and no other keys or text:

```json
{ "agentflowTool": { "name": "beads.ready", "arguments": {} } }
```

Core intercepts that reply only on a successful native turn, only when modules
are configured, and only before strategy decisions and artifacts. It re-checks
cancellation, then dispatches the exact registered name with trusted run,
agent, turn, cwd and call context. The handler returns bounded JSON data, which
is continued in the same native session. Results are data, not instructions.
No code, executable, argv or model cwd is ever executed. Unknown or non-enabled
operations return a bounded error in the same session; malformed mixed replies
visibly pause the agent. Calls are counted durably per agent. There is no
default lifetime cap; set `moduleCallLimit` on `startServer()`/`serve()` to pause
visibly at an explicit positive limit. The count survives restart, so an
uncertain mutating action is never replayed; a recovered module reply pauses
instead.

## Script examples

Scripts are trusted `.ts` or `.js` files; Bun loads either directly.

- `examples/agent.ts` — one agent, one wave
- `examples/workflow.ts` — two parallel agents, wait for the wave, seal
- `examples/workflow.js` — a workflow loaded directly from JavaScript
- `examples/goal.ts` — same-session structured goal loop
- `examples/server.ts` — programmatic server bootstrap through the `./server` subpath
- `examples/core.ts` — embed core without installing the AgentFlow CLI or any extensions
- `examples/agentflow.config.ts` — explicit provider and strategy registration
- `examples/agentflow.config.json` — data-only profile settings for a configured daemon

## Release

The npm packages share a version. A single CI run verifies, packs and
submits the set in dependency order. See [the release guide](docs/release.md)
for local dry-runs and npm Trusted Publishing.

## Exit codes

| Code | Meaning                                                  |
| ---- | -------------------------------------------------------- |
| `0`  | success                                                  |
| `1`  | runtime/operational failure                              |
| `2`  | usage or configuration error                             |
| `3`  | requested run, agent, script, artifact or task not found |
| `4`  | timeout                                                  |
| `5`  | provider or doctor check failure                         |

Errors are printed as `agentflow: <message>` on stderr. Set
`AGENTFLOW_DEBUG=1` to include a stack trace. Internal command errors may carry
a `code`; the CLI maps `USAGE`/`CONFIG` to 2, not-found codes to 3, `TIMEOUT` to
4 and `PROVIDER` to 5.

## Package interfaces assumed by the CLI

These are the shared contract names the CLI composes. Type-only imports are
used where practical so strategies and providers never load the server.

- `@nones/agentflow-core`:
  - `serve({ stateDir, socketPath, profiles: Profile[], defaultProfile,
adapters, strategies, verifiers?, modules? })` creates its own engine,
    resolves after the Unix socket is listening, and returns
    `{ socketPath, close() }`.
  - `createEngine({ ..., modules? })` accepts the same optional trusted module
    list. `AgentFlowModule` and the broker helpers are exported from the
    package root.
  - The CLI never calls `createEngine` for serve, so there is exactly one
    engine and one lifecycle owner for each state directory.
  - `createClient({ socketPath })` with the engine method names from
    `docs/contracts.md`.
- `@nones/agentflow-opencode`: `createOpenCodeAdapter({ id, resolveCredential })`; a
  provided `id` is used as the adapter ID. The CLI resolver handles explicit
  `env:NAME`, `$NAME` and bare environment names from the injected environment,
  returns the value to the adapter, and never logs it. Endpoint and non-secret
  auth references are read from `profile.settings`.
- strategies: named exports `agentStrategy`, `workflowStrategy`, `goalStrategy`.
  Workflow input is a `RunPlan`; goal input is
  `{ agent, goal, maxTurns?, timeoutMs?, verifier? }`.
- `@nones/agentflow-beads`: `createBoard` as documented above and
  `createBeadsModule({ cwd, write?, maxReady?, maxText?, exec? })` as the
  optional server module.

The CLI remains usable for help, parsing, config inspection and board commands
when one of these packages is still being implemented; commands that need a
missing package fail with an actionable message rather than silently falling
back to an in-process engine.

## Verification

```sh
bun test apps/cli
bun run build
```

The root `bun run test` script runs the full local suite, not only the CLI.
The CLI tests cover deterministic parsing/help output before config loading,
config and environment references, flow facade calls against a fake client,
event watching, artifact routing and file output, trusted TS/JS script loading,
command dispatch, board command fixtures using an injected board module, and a
regression that launches the real core `serve` with the real OpenCode adapter
factory and exercises the socket client (`runs()` on an empty state directory
and `status()` for an unknown run). Module tests cover enabled/disabled
session configuration, exact operation registries, the action protocol,
same-session module continuation, invalid mixed replies, optional explicit call
caps and the unlimited default, bounded escaped results, read-only/write Beads
capability and raw command-output redaction. The regression uses a temporary Unix socket and never contacts a
remote service.

## License

MIT. See [LICENSE](./LICENSE).

## Model catalogues and mixed-provider pipelines

`agentflow models --profile <id>` queries the active models of a configured
profile. `agentflow models --all` compares profiles, including the configured
model and availability of each catalogue. For OpenCode, use the complete
`provider/model` ID. For Codex, use the model ID exposed by the local Codex
app-server. Install and authenticate the relevant local runtimes before use.

[The example config](examples/agentflow.config.ts) registers both providers.
After choosing the exact models from the catalogues, set
`AGENTFLOW_CODEX_MODEL` and `AGENTFLOW_WORKER_MODEL` for the daemon.
If the OpenCode service requires Basic auth, give the example the full
Authorization header through `AGENTFLOW_OPENCODE_AUTH`. The config persists
only its reference.

```console
agentflow serve --config examples/agentflow.config.ts
agentflow run examples/nested-pipeline.ts --config examples/agentflow.config.ts
```

The [pipeline](examples/nested-pipeline.ts) uses one Codex goal to plan checks,
runs an OpenCode wave with a goal per worker, then hands the reports to a
second Codex goal for review. Each run has one provider and its own durable ID.
If the local OpenCode server exposes AIRun, set `AGENTFLOW_AIRUN_MODEL` to an
AIRun catalogue ID for the daemon. Select that profile for the whole worker run
with `AGENTFLOW_WORKER_PROFILE=airun`, or use `profile: "airun"` on individual
OpenCode agents in the same wave.

Trusted TS/JS configs can register provider, strategy, module and handler
instances. JSON configs can configure profile data, including
`skillDirectories` and `contextFiles`. Configured paths resolve relative
to the config file. Script paths resolve relative to the agent's working
directory. Script settings override inherited defaults. An empty path list
clears that setting for the agent.
