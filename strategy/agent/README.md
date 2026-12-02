# `@nones/agentflow-strategy-agent`

The single-agent strategy for AgentFlow, plus the `agent()` builder for
validated, serializable agent specifications.

## Install

```sh
bun add @nones/agentflow-strategy-agent
```

Bun 1.4.5 or newer is required.

## Build an agent

```ts
import { agent } from "@nones/agentflow-strategy-agent";

const reviewer = agent({
  id: "reviewer",
  prompt: "Review the current diff and report concrete issues.",
  cwd: process.cwd(),
  model: "provider/model", // optional; profile.model is used otherwise
});
```

Accepted fields are `id`, `prompt`, `cwd`, `profile`, `model`, `settings`,
`strategy` and `strategyInput`. Unknown fields, invalid IDs, empty required
strings, non-JSON settings, circular values and non-finite numbers are rejected.
The returned `AgentSpec` is a fresh object; nested settings and strategy input
are JSON-cloned.

## Compile a run plan

```ts
import { agent, agentStrategy } from "@nones/agentflow-strategy-agent";

const plan = agentStrategy.compile({
  agent: agent({
    id: "reviewer",
    prompt: "Review the current diff and write a JSON report.",
    cwd: process.cwd(),
  }),
  artifacts: [{ id: "report", type: "json", required: true }],
});
```

Input is `{ agent, artifacts? }`. Output is a one-wave `RunPlan` with wave ID
`wave-1`. Artifact declarations must have unique IDs, a `json`, `text` or `file`
type, boolean `required` and an object `schema` when present.

## Use with AgentFlow

Start it through the CLI:

```ts
const run = await flow.start({
  strategy: "agent",
  input: {
    agent: {
      id: "reviewer",
      prompt: "Review the current diff.",
      cwd: process.cwd(),
    },
  },
});
```

Or register the strategy when composing a server programmatically:

```ts
import type { ServeOptions } from "@nones/agentflow-core";
import { agentStrategy } from "@nones/agentflow-strategy-agent";

const strategyOptions = {
  strategies: [agentStrategy],
} satisfies Pick<ServeOptions, "strategies">;
```

The strategy sets `singleAdapter: true`, so one run cannot mix provider
adapters.

## Documentation

- [Single-agent example](https://github.com/nones-tools/agentflow/blob/main/examples/agent.ts)
- [Core contracts](https://github.com/nones-tools/agentflow/blob/main/docs/contracts.md)
- [Repository README](https://github.com/nones-tools/agentflow/blob/main/README.md)
- [Issues](https://github.com/nones-tools/agentflow/issues)

## License

MIT. See [LICENSE](https://github.com/nones-tools/agentflow/blob/main/LICENSE).
