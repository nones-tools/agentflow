# Author and operate a run

Put your script in a trusted local project. Use either `.ts` or `.js`. Ask the installed CLI for its help and use the repository examples that match the installed version.

From a project directory, set up and start the server with the intended
profile configuration.

```sh
bun add -D @nones/agentflow @nones/agentflow-opencode @nones/agentflow-strategy-workflow
agentflow init --format ts
agentflow config trust ./agentflow.ts
agentflow serve
```

A server bootstrap can import `createEngine` or `serve` directly from
`@nones/agentflow-core`. Register your own providers and strategies or install
only the packages you need. The CLI has the same explicit registration model.
Import the provider factory and strategy in `agentflow.ts`, place them in
`providers` and `strategies`, and pass the imported strategy object to
`flow.start({ strategy, input })` in the workflow script.

Optional modules are separately installed. Pass `modules` in trusted config
or to `startServer`/`serve` only for an assignment that needs them. The Beads
module is read-only by default and its guards apply to that server's agents.

```ts
import { createBeadsModule } from "@nones/agentflow-beads";
import { startServer } from "@nones/agentflow/server";

await startServer({
  modules: [createBeadsModule({ cwd: "/canonical/repo", write: true })],
});
```

The agent calls a registered operation by replying with exactly one JSON object, for example `{"agentflowTool":{"name":"beads.ready","arguments":{}}}`. Results return as bounded board data in the same session. Do not instruct an agent to run `bd` directly or to improvise argv.

```sh
agentflow run workflows/review.ts --profile opencode-work
agentflow status RUN_ID
agentflow attach RUN_ID reviewer
agentflow send RUN_ID reviewer --message "Check the regression example."
agentflow append RUN_ID next-wave.json
agentflow seal RUN_ID
agentflow output RUN_ID findings
agentflow output RUN_ID findings --to findings.json
```

Choose the agent strategy for one bounded turn. Choose the workflow strategy for ordered waves and decide whether the next wave can be planned ahead or needs the earlier outputs. Choose the goal strategy for a repeated loop against specific acceptance criteria. Register a verifier when the program can validate evidence such as a parsed report or a test result. Pause on an explicit blocker and resume the same goal after the blocker is resolved.

The server enforces the shared quota for all profiles in the same quota group. Check `agentflow limits` before adjusting a concurrency configuration. Distinguish a provider cooldown from a failed assignment.

For an OpenCode agent producing a named output, declare its artifact in the run plan and specify the final JSON shape in the prompt. For example, return `{"artifacts":{"findings":[]}}` for a JSON artifact with ID `findings`. Read the result through `flow.output(runId, "findings")` or the CLI.

## Configured extensions and session context

A trusted `agentflow.ts` or `agentflow.js` can import and instantiate
`providers`, `strategies`, `modules` and `handlers` in its default export.
Start `agentflow serve` with that configuration so its runtime methods stay
in the daemon. A JSON config supplies data such as `profiles`,
`skillDirectories` and `contextFiles`. Top-level paths are defaults for all
profiles. Profile paths override them. An agent's script settings may
replace either list independently. An empty list clears that inherited
setting. Config paths are relative to the config file and script paths
are relative to the agent's working directory.

Config defaults can also target agents. `agentDefaults` applies to every agent
and named `subagents` presets apply when an agent sets `preset` explicitly.
Precedence is explicit agent fields, then the named preset, then
`agentDefaults`. Each layer may set `profile`, `model` and `settings`
(including `skillDirectories` and `contextFiles`). The selected profile model
still wins over a generic `agentDefaults` model. The daemon resolves these
defaults before it persists an agent spec, so a later config change is not
retroactively applied to existing work.

Use `agentDefaults` for shared session settings and `subagents` for named
presets. An agent's `preset: "reviewer"` selects the `reviewer` entry. Explicit
agent settings take precedence. JSON, JS and TS all support the same data fields.

Treat context files as content shared with the selected provider. Specify
only files the provider should see. Give orchestrators bounded task lists
and pass worker results as data to the final reviewer. The repository's
`examples/nested-pipeline.ts` shows separate Codex planning and review
goals around an OpenCode workflow with per-agent goals.
