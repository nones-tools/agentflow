# Author and operate a run

Put your script in a trusted local project. Use either `.ts` or `.js`. Ask the installed CLI for its help and use the repository examples that match the installed version.

## Set up a project

From a project directory, install the provider package the profiles will use and
set up the local server with the intended configuration.

```sh
# Codex
bun add -D @nones/agentflow @nones/agentflow-codex @nones/agentflow-strategy-workflow

# OpenCode
bun add -D @nones/agentflow @nones/agentflow-opencode @nones/agentflow-strategy-workflow

agentflow init --format ts
agentflow config trust ./agentflow.ts
agentflow serve
```

`agentflow init` scaffolds an OpenCode starter. Replace its provider factory and
profile with the provider this project uses. Review the generated config before
trusting it.

A server bootstrap can import `createEngine` or `serve` directly from
`@nones/agentflow-core`. Register your own providers and strategies or install
only the packages you need. The CLI has the same explicit registration model.
Import the provider factory and strategy in `agentflow.ts`, place them in
`providers` and `strategies`, and pass the imported strategy object to
`flow.start({ strategy, input })` in the workflow script.

## Provider configuration examples

These complete examples are trusted `defineConfig` default exports. Register
only the adapter and strategies the script imports. Keep credential values in
trusted host code; config stores only references.

### Codex

Codex uses the installed Codex CLI and its own authentication. The model is the
native ID exposed by the local Codex app-server.

```ts
import { defineConfig } from "@nones/agentflow";
import { createCodexAdapter } from "@nones/agentflow-codex";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

export default defineConfig({
  providers: [createCodexAdapter()],
  strategies: [workflowStrategy],
  defaultProfile: "planner",
  profiles: {
    planner: {
      adapter: "codex",
      model: "<native model ID from agentflow models>",
      settings: { sandbox: "read-only", approvalPolicy: "never" },
    },
  },
});
```

Use `sandbox: "read-only"` for planning and review. The default is
`workspace-write` with on-request approval. Codex turns use `codex exec --json`,
and later goal turns resume the native thread. Fine-grained per-resource module
permissions and live steering are unavailable in this adapter.

### OpenCode

OpenCode connects to a loopback service. Keep the endpoint and authentication
reference in the profile and resolve the credential in trusted host code. The
model is the complete `provider/model` ID exposed by that service.

```ts
import { defineConfig } from "@nones/agentflow";
import { createOpenCodeAdapter } from "@nones/agentflow-opencode";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

const authReference = "env:OPENCODE_TOKEN";
const resolveCredential = (reference: string) =>
  reference === authReference ? Bun.env.OPENCODE_TOKEN : undefined;

export default defineConfig({
  providers: [createOpenCodeAdapter({ resolveCredential })],
  strategies: [workflowStrategy],
  defaultProfile: "worker",
  profiles: {
    worker: {
      adapter: "opencode",
      endpoint: "http://127.0.0.1:4096",
      auth: { type: "bearer", ref: authReference },
      model: "<provider/model from agentflow models>",
    },
  },
});
```

The adapter never reads credential files or stores; only the trusted resolver
above reads the environment. Keep the endpoint loopback unless a deliberate
deployment sets `allowNonLoopback`. This adapter can attach module instructions
and enforce their per-resource guards.

Use `agentflow models --profile <id>` to discover the exact model IDs for either
provider. Use `--all` to compare profiles. Do not invent a model ID or copy a
similar display name. A run uses one adapter; for a mixed-provider pipeline,
start separate runs and pass earlier results as data.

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

Use modules with an adapter that enforces their guards, such as OpenCode. The
Codex adapter does not provide per-resource module permissions.

The agent calls a registered operation by replying with exactly one JSON object, for example `{"agentflowTool":{"name":"beads.ready","arguments":{}}}`. Results return as bounded board data in the same session. Do not instruct an agent to run `bd` directly or to improvise argv.

## Run and observe

```sh
agentflow run workflows/review.ts --profile worker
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

For an agent producing a named output, declare its artifact in the run plan and specify the final JSON shape in the prompt. For example, return `{"artifacts":{"findings":[]}}` for a JSON artifact with ID `findings`. Read the result through `flow.output(runId, "findings")` or the CLI.

## Dynamic steps and parallel runs

Register `createShellHandler({ name, argv })` in trusted daemon configuration.
Use `shellStrategy` for one command or include `shellStep` in a workflow's
`scripts` list. Run these steps from a shell-only server or use a command wave
alongside agents and `goalAgent` specifications. Choose commands by handler
name. Pass declared dependencies to a command as JSON data with
`stdin: "upstream"`.

Use `waitWave(runId, waveId)` and read the completed wave's agent results or
`steps[].data`. Then call `append(runId, { waves, scripts, gates })` with the
next work. Reserve a position using `{ id, agents: [], hole: true }` and
fill it by appending the same wave ID without `hole`. Leave the run unsealed
until outstanding holes are resolved. An empty fill skips that branch.

For concurrent workflows, start and await independent runs in `Promise.all`
and return the array. Each branch can select its own workflow strategy,
profile, goals, subagents and Beads SDK board. Create boards with
`createBoard({ cwd })` for explicit repository paths.

Launch independent daemons with `agentflow serve --isolate --compact` and use the
socket and state directory in the startup record. `agentflow run --service-info`
includes the invocation ID for `agentflow logs <invocation-id> --json`,
including when the script fails after starting work.
Use a shell step's attempt ID to inspect that operation. `--debug` enables
diagnostics on stderr and reports the invocation ID at startup.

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
goals around an OpenCode worker wave with per-agent goals.

## Web UI presentations

Install `@nones/agentflow-ui` separately. Use the same trusted project config
and daemon for the CLI and the web console. In `presentationConfiguration`,
use strategy IDs as keys. Change the title, layout or sections to fit a
workflow. Presentation metadata only affects the display. The console opens on
running work; configured timeline and artifact sections lead the workflow
surface, and remaining sections keep their order behind an on-demand Details
control. An explicit `sections: []` leaves the workflow surface intentionally
minimal. Empty optional integrations are hidden, and read-only runs never gain
fake stop or resume controls.

Import trusted Web UI modules in executable configuration and register them
under `ui.modules`. Use the Details tab and step inspector to inspect the Beads
board, visible messages and safe tool activity.

Use the optional `@nones/agentflow-ui/orca` module to open the console in an Orca
workspace tab. For DeepSeek Harness, mount `@nones/agentflow-ui/deepseek-harness/plugin`
in an explicit local Cordis patch with the console's loopback URL. Its
`agentflow_ui` tool reads runs, history and linked tasks. Use AgentFlow's CLI
for operations that change runs.
