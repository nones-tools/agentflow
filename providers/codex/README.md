# @nones/agentflow-codex

The AgentFlow adapter for an installed Codex CLI. Bun and a configured Codex
installation are required. Codex owns its authentication. AgentFlow neither
reads credential files nor forwards arbitrary environment secrets.

```ts
import { createCodexAdapter } from "@nones/agentflow-codex";

const adapter = createCodexAdapter();
const profile = { id: "planner", adapter: "codex", settings: {} };
console.log(await adapter.listModels(profile));
```

The catalogue comes from the local Codex app-server's `model/list`. It
excludes hidden entries and returns the exact native model IDs. Catalogue
visibility alone does not prove a specific model invocation is available.
Use `agentflow models --profile planner` to discover your configuration and
set the model in the profile or explicitly in the script.

Turns use `codex exec --json` with the selected model and agent working
directory. After the first turn reports a native thread ID, later goal turns
resume that thread. The adapter exposes the native receipt to AgentFlow and
leaves ambiguous executions interrupted for operator review. It does not
submit a new turn on recovery. Set `profile.settings.sandbox` to
`read-only` for planning and review workflows. The default is
`workspace-write` with `on-request` approval. Custom session instructions
are included in the first message. Fine-grained per-resource AgentFlow module
permissions and live steering are unavailable in this adapter.

See the [mixed pipeline example](../../examples/nested-pipeline.ts).
