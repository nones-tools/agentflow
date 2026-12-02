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
  profile?: string;
  artifacts?: ArtifactDeclaration[];
  sealed?: boolean;
}
```

Compilation validates and deeply clones the plan. Wave IDs must be unique, agent
IDs must be unique across the whole run, and every wave must contain at least one
agent. Artifacts follow the same rules as the agent strategy: unique IDs, a
`json`, `text` or `file` type, boolean `required` and an object `schema` when
present. An empty unsealed plan is a valid idle queue; a sealed empty plan is
preserved.

## Use with AgentFlow

Through the CLI:

```ts
const run = await flow.start({
  strategy: "workflow",
  input: plan,
});

const runId = run.id ?? run.runId;
if (!runId) throw new Error("Missing run ID");
await flow.waitWave(runId, "inspect");
await flow.seal(runId);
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

## Documentation

- [Workflow example](https://github.com/nones-tools/agentflow/blob/main/examples/workflow.ts)
- [JavaScript workflow example](https://github.com/nones-tools/agentflow/blob/main/examples/workflow.js)
- [Core contracts](https://github.com/nones-tools/agentflow/blob/main/docs/contracts.md)
- [Repository README](https://github.com/nones-tools/agentflow/blob/main/README.md)
- [Issues](https://github.com/nones-tools/agentflow/issues)

## License

MIT. See [LICENSE](https://github.com/nones-tools/agentflow/blob/main/LICENSE).
