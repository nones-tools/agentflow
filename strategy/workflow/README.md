# Workflow strategy

`workflowStrategy.compile(input)` accepts a `RunPlan` shape:

```ts
{
  waves: WaveSpec[];
  profile?: string;
  artifacts?: ArtifactDeclaration[];
  sealed?: boolean;
}
```

It validates and deeply clones the plan. Wave IDs must be unique, agent IDs must
be unique across the whole run (agents are addressed by ID), every wave must
contain at least one agent, and artifacts follow the same rules as the agent
strategy. An empty unsealed plan is a valid idle queue; a sealed empty plan is
preserved.

`workflowStrategy.singleAdapter` is `true`, so core can reject profile changes
that would resolve to a different adapter within one run.
