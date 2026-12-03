# `@nones/agentflow-strategy-workflow`

The wave-based workflow strategy for AgentFlow. A run plan contains ordered
waves; agents inside one wave run in parallel, and later waves can be appended
until the run is sealed.

## Install

```sh
bun add @nones/agentflow-strategy-workflow
```

Bun 1.4.5 or newer is required.

## Compile a plan

```ts
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

const plan = workflowStrategy.compile({
  waves: [
    {
      id: "inspect",
      agents: [
        {
          id: "tests",
          prompt: "List the CLI test files without modifying anything.",
          cwd: process.cwd(),
        },
        {
          id: "contracts",
          prompt: "Summarize the core client methods.",
          cwd: process.cwd(),
        },
      ],
    },
  ],
  artifacts: [{ id: "summary", type: "text", required: false }],
});
```

The input is already a `RunPlan`:

```ts
{
  waves: WaveSpec[];
  scripts?: PlanHandlerStep[];
  gates?: PlanHandlerStep[];
  profile?: string;
  artifacts?: ArtifactDeclaration[];
  sealed?: boolean;
}
```

Compilation validates and deeply clones the plan. Wave IDs must be unique and
agent IDs must be unique across the whole run. A wave can contain agents,
registered script or gate steps, or an empty reservation marked `hole: true`.
Core waits at a hole until `append` adds work to its wave or closes it empty.
Artifacts follow the same rules as the agent strategy: unique IDs, a
`json`, `text` or `file` type, boolean `required` and an object `schema` when
present. An empty unsealed plan is a valid idle queue; a sealed empty plan is
preserved.

## Use with AgentFlow

Through the CLI:

```ts
const run = await flow.start({
  strategy: workflowStrategy,
  input: plan,
});

await flow.waitWave(run.id, "inspect");
await flow.seal(run.id);
```

Programmatically:

```ts
import type { ServeOptions } from "@nones/agentflow-core";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

const strategyOptions = {
  strategies: [workflowStrategy],
} satisfies Pick<ServeOptions, "strategies">;
```

The strategy sets `singleAdapter: true`. Core rejects a profile change that
would resolve to a different adapter within one run, including appended waves.

## Phase/round expansion and templates

Planning helpers are data-only: they never run template source, start agents or
touch run state. A phase/round document expands deterministically into the same
wave plan the engine already accepts, plus stable step keys, dependencies,
provenance and a content digest.

```ts
import {
  expandWorkflow,
  expansionToRunPlan,
  previewWorkflowTemplate,
} from "@nones/agentflow-strategy-workflow";

const expansion = expandWorkflow({
  phases: [
    {
      id: "plan",
      cwd: process.cwd(),
      rounds: [
        {
          id: "scan",
          agents: [{ id: "reviewer", prompt: "Review", model: "m-1" }],
          gates: [
            {
              id: "ok",
              gate: "builtin.all-succeeded",
              dependsOn: ["reviewer"],
            },
          ],
        },
      ],
    },
  ],
});
// expansion.waves       -> [{ id: "plan/scan", agents: [...] }]
// expansion.steps       -> [{ key: "plan/scan/reviewer", kind: "agent", ... }]
// expansion.digest      -> SHA-256 of the canonical expansion

const plan = expansionToRunPlan(expansion, { sealed: true });
```

Rounds map to waves (`<phase>/<round>`), and each round must contain at least one
agent step. Scripts, gates and modules attach to that round's wave. Rounds may
declare `agents` (plain `AgentSpec` fields), `scripts` (`handler` + optional
`handlerVersion`), `gates` (`gate`) and `modules` (`operation`). Executable
fields are rejected. `mode: "foreach"` with `foreach: [itemKey, ...]` expands
one agent template into `<id>@<itemKey>` steps where each item depends on the
previous one.

Step keys (`<phase>/<round>/<step>`) are the logical inspection namespace.
Engine wave and agent IDs are the same text and keep `/` and `@`, which core
accepts; only control characters and the 256-character cap are rejected.
`sha256Digest` ignores a top-level `digest` field, so re-hashing a published
expansion reproduces `expansion.digest`.

Templates are plain JSON data with a `revision`, an optional parameter JSON
Schema and the phases above. Parameter schemas validate types, bounds,
`required`, defaults and `additionalProperties: false`. Declared parameters are
interpolated into phase data with `{{name}}` / `{{name.path}}` placeholders
(strings, numbers, booleans only; no expressions or callbacks), so the resolved
arguments change the plan digest and can scope approval. `previewWorkflowTemplate`
returns phases/models/profile, the `templateDigest`, the `planDigest` and the
expansion.

## Documentation

- [Workflow example](https://github.com/nones-tools/agentflow/blob/main/examples/workflow.ts)
- [JavaScript workflow example](https://github.com/nones-tools/agentflow/blob/main/examples/workflow.js)
- [Core contracts](https://github.com/nones-tools/agentflow/blob/main/docs/contracts.md)
- [Repository README](https://github.com/nones-tools/agentflow/blob/main/README.md)
- [Issues](https://github.com/nones-tools/agentflow/issues)

## License

MIT. See [LICENSE](https://github.com/nones-tools/agentflow/blob/main/LICENSE).
