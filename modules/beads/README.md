# `@nones/agentflow-beads`

A narrow, local Beads integration for AgentFlow. It provides:

- a typed board API over one existing repository; and
- an optional AgentFlow server module for agent access to that board.

The operator board API always exposes its mutation methods. Only the optional
**agent module** is read-only by default: claim, status, close and unblock
operations are exposed to agents only when a trusted caller passes `write: true`.

The package never opens the Beads database. It runs fixed `bd` argv vectors with
`--sandbox` through an injected executor, pins `BEADS_DIR` to the selected
repository, requests JSON and bounds captured output. It never initializes
Beads, never falls back to a home/global workspace and never uses a shell.

## Install

For the board API:

```sh
bun add @nones/agentflow-beads
```

To compose the server module with the `agentflow` server bootstrap:

```sh
bun add @nones/agentflow-beads @nones/agentflow
```

Bun 1.4.5 or newer and a local `bd` executable are required.

## Board API

Select a repository that already contains `.beads`:

```ts
import { createBoard } from "@nones/agentflow-beads";

const board = createBoard({ cwd: process.cwd() });

const ready = await board.ready();
if (ready.length === 0) throw new Error("No ready issues");
const issue = await board.show(ready[0].id);

await board.claim(issue.id);
await board.close(issue.id, {
  reason: "Implementation verified",
  evidence: "bun test passed",
});
```

`createBoard({ cwd, exec?, maxOutputBytes? })` returns:

| Method                                       | Behavior                                                       |
| -------------------------------------------- | -------------------------------------------------------------- |
| `workspace()`                                | Confirm and describe the repository's real `.beads` workspace. |
| `ready()`                                    | List ready issues in the order Beads returns them.             |
| `show(id)`                                   | Read one issue by exact ID.                                    |
| `claim(id)`                                  | Atomically claim an issue with `bd update <id> --claim`.       |
| `status(id, status)`                         | Set `open`, `in_progress`, `blocked` or `deferred`.            |
| `close(id, { reason, evidence? })`           | Close with a required reason and optional evidence.            |
| `unblock(issueId, dependencyId, { reason })` | Remove one dependency that is currently listed on the issue.   |

Closing requires `close()`; `status("closed")` is rejected. Removing a
dependency always requires a reason. Failures are typed as `BoardError`
subclasses such as `BoardValidationError`, `BoardWorkspaceError`,
`BoardCommandError`, `BoardProtocolError`, `BoardExecutionError`,
`BoardInputError` and `BoardOutputError`.

The board does not persist a run/agent association. If you need one, validate
and serialize it yourself:

```ts
import {
  createAssignmentLink,
  parseAssignmentLink,
  serializeAssignmentLink,
} from "@nones/agentflow-beads";

const link = createAssignmentLink({
  issueId: "af-123",
  runId: "run-123",
  agentId: "planner",
});
const stored = serializeAssignmentLink(link);
const restored = parseAssignmentLink(stored);
```

## Agent module: read-only by default

```ts
import { createBeadsModule } from "@nones/agentflow-beads";
import { startServer } from "@nones/agentflow/server";

const handle = await startServer({
  configPath: "./agentflow.config.json",
  modules: [
    createBeadsModule({
      cwd: "/path/to/beads-repository",
      // write: true, // opt in only when agents should mutate the board
    }),
  ],
});
```

With the default settings, agents can call only:

| Operation     | Arguments              | Result                         |
| ------------- | ---------------------- | ------------------------------ |
| `beads.ready` | `{ "limit"?: number }` | Bounded short issue summaries. |
| `beads.show`  | `{ "id": string }`     | One short issue summary.       |

Passing `write: true` additionally enables:

| Operation       | Arguments                                                                        |
| --------------- | -------------------------------------------------------------------------------- |
| `beads.claim`   | `{ "id": string }`                                                               |
| `beads.status`  | `{ "id": string, "status": "open" \| "in_progress" \| "blocked" \| "deferred" }` |
| `beads.close`   | `{ "id": string, "reason": string, "evidence"?: string }`                        |
| `beads.unblock` | `{ "issueId": string, "dependencyId": string, "reason": string }`                |

Module options:

```ts
createBeadsModule({
  cwd: string,          // required, canonical existing repository
  write?: boolean,      // default false (read-only)
  maxReady?: number,    // default 20, hard cap 50
  maxText?: number,     // default 400 characters per summary field
  exec?: BoardExecutor, // test injection
});
```

The module's `cwd` is fixed at construction. Model arguments cannot supply a
working directory, executable, argv or environment, and unknown arguments are
rejected. The module also installs native session permission intents that deny
common direct `bd` and `agentflow board` shell forms plus scoped `.beads` reads
and edits. These are provider guardrails, not an OS sandbox.

## Action protocol

The model requests an operation by replying with exactly one JSON object and no
other text or keys:

```json
{ "agentflowTool": { "name": "beads.ready", "arguments": { "limit": 5 } } }
```

Core dispatches only an exact registered operation on a successful turn. The
bounded JSON result continues in the same session as data. An unknown or
disabled operation executes nothing and returns a bounded error. See
[Opt-in modules](https://github.com/nones-tools/agentflow/blob/main/docs/modules.md)
for the full lifecycle and call limits.

## CLI

The operator-facing `agentflow board` command uses `createBoard` directly and
does not require the daemon or the agent module:

```sh
agentflow board ready --cwd ~/projects/my-repo
agentflow board claim af-123 --run run-123 --agent planner
```

## Documentation

- [Modules guide](https://github.com/nones-tools/agentflow/blob/main/docs/modules.md)
- [Server module example](https://github.com/nones-tools/agentflow/blob/main/examples/server.ts)
- [Core contracts](https://github.com/nones-tools/agentflow/blob/main/docs/contracts.md)
- [Repository README](https://github.com/nones-tools/agentflow/blob/main/README.md)
- [Issues](https://github.com/nones-tools/agentflow/issues)

## License

MIT. See [LICENSE](https://github.com/nones-tools/agentflow/blob/main/LICENSE).
