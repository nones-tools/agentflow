# Opt-in server modules

Modules add optional agent capability without changing ordinary AgentFlow runs.
They are trusted programmatic definitions passed to `serve()`,
`startServer({ modules })` or the `modules` field of a trusted TS/JS config.
Install `@nones/agentflow-beads` for its module factory. Register the result
with the intended config or embed it directly in core.
There is no runtime download or provider-wide registration.

## Core interface

```ts
interface AgentFlowModule {
  id: string; // lowercase, unique, e.g. "beads"
  instructions: string; // concise session-only text
  operations: Array<{
    name: string; // exact, namespaced: "beads.ready"
    description?: string;
    handler(
      args: unknown,
      context: {
        runId: string;
        agentId: string;
        turnId: string;
        turn: number;
        call: number; // 1-based per agent
        cwd: string; // admitted agent cwd, never model-supplied
        signal?: AbortSignal;
      },
    ): unknown | Promise<unknown>;
  }>;
  permissions?: Array<{
    action: string; // provider-native matcher, e.g. "shell", "read", "edit"
    resource: string;
    effect: "allow" | "deny";
  }>;
}
```

Core validates ids, operation names, handlers, permissions and duplicates at
startup. A module's operations must start with `<module id>.`; operation names
must be globally unique. With `modules` omitted or empty, no session
configuration is passed to the adapter and no reply is inspected.

## Session behavior

The first time an agent opens a native session, core passes one optional
provider-neutral configuration:

- the combined short module instructions, attached only to that session;
- the combined native permission intents.

The OpenCode adapter creates the session with the permissions and then calls
`PUT /api/experimental/session/{sessionID}/instructions/entries/agentflow_modules`
with `{ value }` before any prompt. No global config or provider-wide MCP
registration is used. Ordinary profiles and permissions are not bypassed.

These permission entries are guardrails interpreted by the provider. They are
not an OS sandbox, and a determined process could still attempt other paths.
AgentFlow's own board operations keep the existing local boundary: fixed argv,
no shell interpolation, `bd --sandbox`, `BEADS_DIR` pinned to the selected
repository, file-only Git protocol, workspace checks and bounded output.

## Action protocol

On a successful native turn, core parses the assistant text only if it is
exactly one JSON object with exactly one top-level key:

```json
{ "agentflowTool": { "name": "beads.ready", "arguments": {} } }
```

Extra top-level keys (for example mixed artifacts), extra `agentflowTool` keys,
arrays, code fences and surrounding text are invalid. With modules enabled,
invalid protocol replies pause the agent visibly; they do not become a silent
success. Unknown or disabled operation names execute nothing and return a
bounded error in the same session.

A valid registered call is checked against cancellation. Calls are counted
durably per agent with no default lifetime cap. Set optional
`moduleCallLimit` (a positive safe integer) on `EngineOptions`/`ServeOptions` or
`startServer` to pause visibly when that explicit count is reached. Calls are
audited as short `module.tool_call` / `module.tool_result` events (`name`, turn,
call, settlement) without raw outputs. The handler returns
JSON, bounded to 16,384 UTF-16 code units after serialization. The result continues in the same
session as a `<agentflow-module-result>` data block, followed by an ordinary
turn. Strategy decisions and artifacts run only after no module call remains.

Call counts are derived from durable events. A daemon restart never replays an
uncertain module operation: an in-flight turn or a recovered module reply pauses
the run for operator review.

## Bundled Beads module

```ts
import { createBeadsModule } from "@nones/agentflow-beads";

const module = createBeadsModule({
  cwd: "/canonical/repository", // must already exist and use .beads
  write: true, // opt-in; default is read-only
  maxReady: 20, // default 20, hard cap 50
  maxText: 400, // summary field cap
});
```

Read-only operations:

- `beads.ready` — `{ "limit"?: number }`, bounded short issue summaries.
- `beads.show` — `{ "id": string }`, one short summary.

Opt-in write operations (`write: true`):

- `beads.claim` — `{ "id": string }`.
- `beads.status` — `{ "id": string, "status": "open" | "in_progress" | "blocked" | "deferred" }`.
- `beads.close` — `{ "id": string, "reason": string, "evidence"?: string }`.
- `beads.unblock` — `{ "issueId": string, "dependencyId": string, "reason": string }`.

Arguments are explicit; `cwd`, argv, environment and unknown keys are rejected.
The module uses its configured canonical repository only. It never initializes
Beads, falls back to a global workspace, or returns raw `bd` stdout/stderr.
Summaries carry bounded id/title/status/priority/type/assignee/description and a
short dependency list; the whole board is never placed in instructions.

The module's native guards deny common direct `bd` shell forms,
`agentflow board` shell forms (including repo-local
`bun apps/cli/src/main.ts board ...`) and scoped `.beads` read/edit patterns.
The human `agentflow board` command remains available to operators and does not
require enabling the agent module.
