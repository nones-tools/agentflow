# Use AgentFlow in a project

Run `agentflow init` from the directory where you want to run workflows.
It adds a starter config and workflow, a guide at `.agentflow/AGENTS.md`
and a link from the project's `AGENTS.md`. Existing instructions and
configuration are preserved. Use `--dry-run` to see the file plan.

```sh
bun add -D @nones/agentflow @nones/agentflow-opencode @nones/agentflow-strategy-workflow
agentflow init --dry-run
agentflow init --format ts
agentflow config trust ./agentflow.ts
agentflow providers
agentflow models --all
agentflow serve
```

Run the generated `workflow.ts` or `workflow.js` in a second terminal with
`agentflow run workflow.ts` or `agentflow run workflow.js`.

You can also choose `--format js` or `--format json`. Use `config trust`
for executable `.ts` and `.js` configurations. Trust follows the file hash,
so re-run the command after reviewing a change. JSON requires no code trust.
Start the daemon in the project directory so its defaults and modules come
from that project. Register the imported adapter in `providers` and the
imported strategy in `strategies`, then select a model from the local provider.
Pass the imported strategy object to `flow.start({ strategy, input })`.
JSON can contain profile and agent data. Use a trusted global TS or JS config
to register executable extensions when the project config is JSON.

## Configure subagents

The global config lives in `~/configs/nones/agentflow/config/`. AgentFlow
loads one `agentflow.json`, `agentflow.ts` or `agentflow.js` there and one
in the invocation directory. The project can override the global values.

The top-level `agentDefaults` applies settings to each admitted agent.
Each entry in `subagents` defines a reusable preset. An agent selects a
preset with `preset`. Explicit settings on the agent take priority.
Both `agentDefaults` and presets accept `profile`, `model` and `settings`.
Use the model configured in the provider profile unless a specific
override is intended. Use `agentflow models --profile <id>` before
selecting a model yourself.

```ts
import { defineConfig } from "@nones/agentflow";

export default defineConfig({
  profiles: {},
  agentDefaults: { settings: { skillDirectories: ["./.agents/skills"] } },
  subagents: {
    reviewer: { settings: { contextFiles: ["./docs/review-context.md"] } },
  },
});
```

Set those same data fields in JSON or JS. Paths in a config resolve against
the file declaring them. Paths set by the script resolve against the agent's
working directory. Use existing directories and context files intended for
the selected provider.

To configure the optional Beads module, install `@nones/agentflow-beads` and add it to a trusted TS or JS
config and include the module in its default export. `profiles: {}` keeps
the profiles declared globally.

```ts
import { createBeadsModule } from "@nones/agentflow-beads";

export default {
  profiles: {},
  modules: [createBeadsModule({ cwd: import.meta.dir })],
};
```

Use the Beads module with an adapter that can enforce its resource guards,
such as OpenCode. It defaults to read-only board operations. For an agent
that needs to change the board, configure `write: true` deliberately.

## Author and operate a run

1. Use one provider adapter per run. Use specific profiles per agent when
   they belong to the same adapter. For a different adapter, start a separate
   run and pass the previous result as data.
2. Put independent assignments in the same wave. Give each agent a precise
   goal, working directory, allowed files and expected evidence. Use
   `goalAgent(input)` from `@nones/agentflow-strategy-goal` to embed a bounded
   goal in a workflow wave. Register `goalStrategy` alongside `workflowStrategy`.
3. Use `agentflow run <script>` from the intended project. Save each run ID
   and follow it with `agentflow inspect <id>` or `agentflow watch <id>`.
   Inspect the run and its diagnostic logs when an agent blocks or fails.
4. Append work with `agentflow append <id> <file>` while the run is open.
   Seal the run once no further work is expected. Check agent and wave
   statuses and read declared outputs with `agentflow output <id> <name>`.

The [mixed-provider example](../examples/nested-pipeline.ts) runs a Codex
planning goal, a wave of OpenCode worker goals and a final Codex review.

See [dynamic workflows](dynamic-workflows.md) for registered shell steps,
reserved waves, concurrent runs with separate Beads boards and logs by
invocation or step attempt ID.
