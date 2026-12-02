# `@nones/agentflow-core`

![AgentFlow Core by Nones Tools](https://raw.githubusercontent.com/nones-tools/agentflow/main/assets/brand/banner-agentflow-core.png)

AgentFlow's runtime contracts, durable store, scheduler, quota manager and local
JSON-lines RPC server/client. Use it to embed the engine in a trusted Bun
process or to run the owner-only Unix socket daemon that the `agentflow` CLI
talks to.

## Install

```sh
bun add @nones/agentflow-core
```

Core is a standalone SDK. It provides the engine, persistence, lifecycle,
optional IPC, and the `ProviderAdapter`, `Strategy`, and `AgentFlowModule`
contracts. It has no dependency on the AgentFlow CLI or extension packages.
See the [core-only example](https://github.com/nones-tools/agentflow/blob/main/examples/core.ts)
for an application that registers its own provider and strategy.

For the daemon example below, install the chosen provider and strategy:

```sh
bun add @nones/agentflow-opencode @nones/agentflow-strategy-agent
```

Bun 1.4.5 or newer is required. The package ships TypeScript source and Bun
loads it directly.

## Start a daemon and client

```ts
import { createClient, serve } from "@nones/agentflow-core";
import { createOpenCodeAdapter } from "@nones/agentflow-opencode";
import { agentStrategy } from "@nones/agentflow-strategy-agent";

const adapter = createOpenCodeAdapter();

const server = await serve({
  stateDir: "/tmp/agentflow-state",
  defaultProfile: "local",
  profiles: [
    {
      id: "local",
      adapter: "opencode",
      model: "provider/model",
      settings: { endpoint: "http://127.0.0.1:4096" },
    },
  ],
  adapters: [adapter],
  strategies: [agentStrategy],
});

const client = createClient({ socketPath: server.socketPath });

try {
  const run = await client.start({
    strategy: agentStrategy.id,
    input: {
      agent: {
        id: "reader",
        prompt: "Summarize README.md without editing files.",
        cwd: process.cwd(),
      },
    },
  });

  // RunStatus: idle | running | paused | completed | failed | cancelled
  let snapshot = await client.status(run.id);
  while (snapshot.status === "idle" || snapshot.status === "running") {
    await Bun.sleep(250);
    snapshot = await client.status(run.id);
  }
  console.log(snapshot.status);
} finally {
  await client.close();
  await server.close();
}
```

`serve()` composes and owns one engine, resolves after the socket is
listening, and returns `{ socketPath, close() }`. The state directory is created
with mode `0700` when missing; an existing directory must already be private and
owned by the current user. A lock prevents two daemons from owning the same
state directory.

When `socketPath` is omitted, the socket is `<stateDir>/s.sock`. Use
`server.socketPath` for `createClient` rather than constructing a separate path:
a custom socket parent must already be a private `0700` directory owned by the
current user. AgentFlow accepts socket paths up to 100 bytes. The socket and its RPC request
size are bounded, and the server speaks one JSON request/response object per
line.

## Embed the engine

When your process already owns the lifecycle and does not need RPC, use
`createEngine()` with the same `profiles`, `adapters`, `strategies` and optional
`modules` arguments:

```ts
import { createEngine, type EngineOptions } from "@nones/agentflow-core";

async function listRuns(options: EngineOptions) {
  const engine = createEngine(options);
  try {
    await engine.ready();
    return engine.runs();
  } finally {
    await engine.close();
  }
}
```

Do not run an embedded engine and a `serve()` daemon against the same state
directory. One engine owns one state directory.

## Engine and client methods

`Engine` and `Client` mirror each other:

- `start(request)` — compile a strategy input and admit a run.
- `runs()`, `status(id)`, `events(id, { after?, agentId? })`.
- `append(id, { waves })`, `send(id, agentId, options)`, `resume(...)`.
- `seal(id)`, `cancel(id)`.
- `limits()`, `output(id, artifactId)`, `close()`.

On the client, `events()` also accepts `waitMs`, `pollIntervalMs` and an
`AbortSignal`. Event waits are cursor polls, so closing a client never changes
daemon state. A client request defaults to a 30-second timeout.

Snapshots and contracts are exported from the package root. Common types include
`Profile`, `AgentSpec`, `WaveSpec`, `RunPlan`, `RunRequest`, `RunSnapshot`,
`WaveSnapshot`, `AgentSnapshot`, `EngineEvent`, `TurnResult`,
`ProviderAdapter`, `Strategy`, `AgentFlowModule` and `SessionPermission`. The
`./types` subpath exports the same contract types.

## Modules

Modules are off by default. Pass `modules` to `serve()` or `createEngine()` to
add session-only instructions, permission intents and exact operation names:

```ts
import { createBeadsModule } from "@nones/agentflow-beads";
import type { ServeOptions } from "@nones/agentflow-core";

const moduleOptions = {
  modules: [createBeadsModule({ cwd: "/path/to/beads-repository" })],
  moduleCallLimit: 12,
} satisfies Pick<ServeOptions, "modules" | "moduleCallLimit">;
```

Core imports no concrete module. See
[Opt-in modules](https://github.com/nones-tools/agentflow/blob/main/docs/modules.md)
for the interface, action protocol and Beads module.

## Other exports

- `Store`, `QuotaManager`, `quotaGroupName` — durable state and admission
  controls.
- `validateRunPlan`, `assertJsonSchema`, `validateJsonSchema`, `SchemaError` —
  plan, artifact and JSON-schema validation.
- `prepareArtifact`, `readArtifactOutput`, `requiredArtifactFailure` — declared
  artifact handling.
- `createModuleBroker`, `parseModuleToolReply`, `moduleResultPrompt` — module
  registry and action protocol.
- `AgentFlowError`, `asAgentFlowError`, `newId` — shared error and ID helpers.

## Documentation

- [Core contracts](https://github.com/nones-tools/agentflow/blob/main/docs/contracts.md)
- [Server bootstrap example](https://github.com/nones-tools/agentflow/blob/main/examples/server.ts)
- [Workflow example](https://github.com/nones-tools/agentflow/blob/main/examples/workflow.ts)
- [Repository README](https://github.com/nones-tools/agentflow/blob/main/README.md)
- [Issues](https://github.com/nones-tools/agentflow/issues)

## License

MIT. See [LICENSE](https://github.com/nones-tools/agentflow/blob/main/LICENSE).
