# `@nones/agentflow-ui`

![AgentFlow UI by Nones Tools](https://raw.githubusercontent.com/nones-tools/agentflow/main/assets/brand/banner-agentflow.png)

A local, read-only browser console for AgentFlow. It reuses the project's
trusted AgentFlow configuration, persisted SQLite runs, provider history and
the local Beads board. Install it separately from the workflow daemon; CLI and
Core do not depend on it.

Bun 1.4.5 or newer is required. The package ships TypeScript and browser
sources and Bun builds the browser entry at startup.

## Install and run

```sh
bun add --global @nones/agentflow-ui
agentflow-ui
agentflow-ui ./path/to/project --config ./agentflow.ts --port 4321
agentflow-ui --demo
```

For project-local imports, use `bun add -D @nones/agentflow-ui` and launch the
installed binary with `bun run agentflow-ui`.

The default listener is `http://127.0.0.1:4321`. `--port 0` chooses a free port.
`--demo` is an explicit fixture mode: the console marks it as non-operational
and reads no project state, board, provider or module data.

Operational mode uses the selected project's config through the same trust
loader as the CLI. Auto-discovered executable configs must already be trusted
with `agentflow config trust`. A browser request cannot change the project,
config, port, command or module scope.

Useful endpoints:

```text
GET /api/health
GET /api/bootstrap
GET /api/runs
GET /api/runs/:runId
GET /api/runs/:runId/activity?after=<cursor>&limit=<n>
GET /api/runs/:runId/tasks?agent=<agentId>&limit=<n>
GET /api/runs/:runId/agents/:agentId/history?after=<cursor>&limit=<n>
GET /api/board
GET /api/board/:issueId
GET /api/modules/:moduleId
```

Every JSON response uses one envelope:

```ts
{ ok: true, data: unknown } | { ok: false, error: string }
```

`GET /api/bootstrap` returns
`{ project, presentation, modules, demo }`. `GET /api/runs` returns a bounded
array of summaries including `id`, `name`, `status`, `strategy`, `adapter`,
`createdAt` and `updatedAt`. Run detail is a normalized persisted record with
redacted configuration, waves, agents, artifacts and persisted nested goals.

`GET /api/runs/:runId/tasks` uses the CLI's read-only `board linked` projection
after the server has resolved the run inside the fixed project scope and (when
`agent` is supplied) verified agent membership.

Pagination uses the wire name `after` for activity and history cursors.

## Extension modules

UI modules are operator-selected data supplied by a trusted TS/JS AgentFlow
config under `ui.modules`. There is no remote import and no browser-selected
module path.

```ts
import { defineWebUiModule } from "@nones/agentflow-ui";

export default {
  profiles: {},
  ui: {
    modules: [
      defineWebUiModule({
        id: "fleet",
        title: "Fleet",
        section: {
          id: "fleet",
          title: "Fleet status",
          kind: "module",
          module: "fleet",
        },
        load: async ({ projectDir, url }) => ({
          projectDir,
          console: url,
          runners: [],
        }),
      }),
    ],
  },
};
```

`load(context)` returns a bounded, serializable projection. The server redacts
secret-like keys and caps the payload. A module that throws or returns
`{ state: "unavailable", reason }` is reported as unavailable without breaking
the rest of the console.

Import `orcaModule` or `deepSeekHarnessModule` from
`@nones/agentflow-ui/orca` or `@nones/agentflow-ui/deepseek-harness` and add it to
`ui.modules`. Orca opens the local console in a workspace tab. DeepSeek Harness
can mount the native JavaScript Cordis entry at
`@nones/agentflow-ui/deepseek-harness/plugin` to read the console through the
`agentflow_ui` tool. See [harness setup](src/harnesses/README.md).

## Safety boundaries

- Loopback bind only; cross-origin requests, non-loopback `Host` values and
  mutating HTTP methods are rejected.
- The project, state directory, socket, board repository and config are fixed
  when the process starts.
- Inspection opens `state.db` read-only and works while the daemon is running,
  offline or stopped. Missing state is reported as absent rather than invented.
- Raw provider reasoning text, tool arguments, prompts, environment contents and
  secret-bearing config fields are never returned. History exposes visible text,
  safe tool names/statuses and reasoning counters only.
- Persisted nested goal agents expose a bounded goal title, `maxTurns`, turns,
  status and a safe reason. The raw agent spec, prompt and verifier are omitted.
- The browser bundle is built with `Bun.build` for the browser target at startup
  and served from an in-memory allowlist. A missing or failing browser build
  stops startup instead of serving a placeholder page.

`createWebUi` prepares the runtime without listening; `serveWebUi` starts the
loopback server and returns a closeable handle with `url`, `port`, `project` and
`demo`.
