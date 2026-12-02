# Author and operate a run

Put your script in a trusted local project. Use either `.ts` or `.js`. Ask the installed CLI for its help and use the repository examples that match the installed version.

From a project directory, set up and start the server with the intended
profile configuration.

```sh
agentflow init --format ts
agentflow config trust ./agentflow.ts
agentflow serve
```

A server bootstrap script can import `serve` from `@nones/agentflow-core`, pass the configured profile and adapter, register the needed strategies, and keep the returned server alive while awaited. Use the CLI for the standard OpenCode profile and standard strategy registry.

Optional modules are programmatic and off by default. Pass `modules` to `startServer`/`serve` only for an assignment that explicitly needs them. The bundled Beads module is read-only unless `write: true` is deliberate; its instructions and native guards apply only to agents in that server's sessions.

```ts
import { createBeadsModule } from "@nones/agentflow/modules/beads";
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
