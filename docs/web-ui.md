# AgentFlow Web UI

The optional `@nones/agentflow-ui` workspace runs a local browser console for AgentFlow. It reuses the CLI configuration, Unix socket, persisted run data and Beads operations. Install and start it separately from the workflow daemon. It opens on running work as a workflow-first inspector with historical access.

```bash
bun add --global @nones/agentflow-ui
agentflow-ui --project .
agentflow-ui --demo
```

From a repository checkout, use `bun apps/web-ui/src/bin.ts --demo`. Operational runs share the same state directory as `agentflow serve`. When the daemon is offline, the console can still read saved runs and captured histories.

## Presentation contract

Core exports data-only `PresentationConfiguration` and `PresentationSection` types. `Strategy.presentationConfiguration` is optional and has no effect on compilation, scheduling, persistence or the daemon protocol. No UI dependencies enter Core.

```ts
interface PresentationConfiguration {
  title?: string;
  layout?: "workflow" | "agents" | "goals";
  sections?: readonly PresentationSection[];
}
interface PresentationSection {
  id: string;
  title: string;
  kind:
    | "overview"
    | "timeline"
    | "agents"
    | "goals"
    | "tasks"
    | "activity"
    | "diagnostics"
    | "artifacts"
    | "module";
  module?: string;
}
```

The built-in strategies declare workflows, agents and goals respectively. An unknown strategy, including one from a historical run, receives the generic view. Resolve each strategy with shallow presentation precedence: built-in/generic defaults, registered strategy metadata, global configuration, project configuration and explicit configuration. A supplied `sections` array replaces the earlier array, including an empty array. Strategy identifiers merge independently. The top-level `presentationConfiguration` map has strategy IDs as keys and is available in JSON and trusted JS/TS project or global configuration.

In a trusted `agentflow.config.ts`, import only the modules the project uses.

```ts
import { defineConfig } from "@nones/agentflow";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";
import { defineWebUiModule } from "@nones/agentflow-ui";

const handoff = defineWebUiModule({
  id: "handoff",
  title: "Team handoff",
  load: () => ({ expectedArtifact: "review-report" }),
});

export default defineConfig({
  profiles: {},
  strategies: [workflowStrategy],
  ui: { modules: [handoff] },
  presentationConfiguration: {
    [workflowStrategy.id]: {
      title: "Release workflow",
      sections: [
        { id: "waves", title: "Waves", kind: "timeline" },
        { id: "tasks", title: "Beads", kind: "tasks" },
        { id: "handoff", title: "Handoff", kind: "module", module: handoff.id },
      ],
    },
  },
});
```

## Package and HTTP surface

The package exports `serveWebUi` and `defineWebUiModule`, and provides the `agentflow-ui` binary. Its default bind address is loopback. It accepts a project directory, an explicit AgentFlow config path and a port. Use the existing trust loader for discovered executable configs. CLI and Core do not depend on the UI. UI imports extension modules only through operator-selected, trusted configuration. Browser requests do not import code or select a workspace, filesystem path, shell command or config.

The UI backend provides a fixed read-only JSON API.

| Route                                          | Data                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------- |
| `GET /api/bootstrap`                           | Resolved presentation, available modules and safe project metadata               |
| `GET /api/runs`                                | Bounded run list scoped to the selected workspace; newest by creation            |
| `GET /api/runs?status=running`                 | Additive project-scoped status filter applied before the cap                     |
| `GET /api/runs/:runId`                         | Redacted snapshot, phases/waves, agents and goal progress                        |
| `GET /api/runs/:runId/activity`                | Bounded persisted timeline, failures and diagnostics                             |
| `GET /api/runs/:runId/agents/:agentId/history` | Normalized visible messages, safe tool summaries and optional reasoning counters |
| `GET /api/board`                               | Beads ready tasks through the CLI board API                                      |
| `GET /api/board/:issueId`                      | Read-only CLI board issue, with fixed workspace scope                            |
| `GET /api/runs/:runId/tasks`                   | Tasks linked to the run, optionally filtered by `agent`                          |
| `GET /api/modules/:moduleId`                   | Data for an operator-enabled extension                                           |

Use the existing CLI APIs (`runCli`/board operations and read-side helpers) or Core client/inspection APIs. Respect page limits and omit raw provider thought text, tool arguments, proxy credentials, environment contents and secret-bearing config fields. Distinguish an unavailable module, offline daemon and empty history. Preserve historical inspection through the existing persisted reader where possible. Render safe diagnostics such as model/profile, strategy, status, timestamps, goal turns, artifact states and redacted config. Read-only handlers reject cross-origin requests, bad Host values and mutating methods.

## Operator experience

The screen is a workflow, not an operations dashboard. A generous header names
the run, states its status in plain language, shows done/total progress and
offers an artifacts jump when the run declared artifacts. A connected vertical
timeline lists named phases or waves with a small colored status dot, readable
status text, and progress right-aligned. Expanded groups use pill-like agent
rows. The active or failing group opens by default; a wave with one step goes
directly to that step, and an empty or pending wave has no useless disclosure.
Large waves show the live step plus failing or blocked steps first, then a real
“N more” control. Selecting a step opens the inspector drawer with the
conversation first; the drawer starts closed.

Artifacts appear as status chips near the timeline rather than a technical
table. Optional integrations, empty settings, empty event payloads and empty
task or module sections stay out of the primary path. Explicit failures and
meaningful technical data remain available. Configured sections keep their
declared order under the on-demand Details control, including an explicit empty
`sections` list. Module sections render only under that Details control. The
console never offers Stop, Resume, Configure or other write controls.

Use a 14–16px prose size with Montserrat, falling back to safe system fonts.
Use JetBrains Mono, Fira Code or Consolas only for code and identifiers. Bundle
fonts locally with relative `@font-face` URLs; the console makes no external
font or asset request.

The console opens on running work. Its clean URL prefers a running execution
even when that run is older than the newest history page, then selects a recent
run only when the operator asks for Recent. An explicit `run` deep link resolves
inside the fixed project and state scope and is never silently redirected: a run
outside the list still loads, and a missing run shows a scoped not-found state.
Automatic refreshes may replace an implicit selection, but never an explicit
link or a run the operator selected.

Create an original compact dark workflow console with a run navigator, workflow
timeline and step inspector. Give active, blocked, failed, idle, paused and
complete work distinct readable statuses. Provide a Running/Recent switch,
search, historical runs, keyboard-accessible step details, visible conversation
history and empty/error/loading states. Default refresh is polling with no
queued request accumulation. Preserve usable navigation on narrow screens.
Fixture or demo data must be explicitly entered and visually marked;
operational mode must use real AgentFlow data.

On compact screens, use the Runs, Workflow and Step controls to switch panes.
The Step control appears only when a step drawer is open. Selecting a run opens
its workflow. Selecting a step opens the inspector; closing it returns to the
workflow. On wider screens, the inspector is a closed drawer that opens beside
the workflow. The selected run, step and task carry across a resize. Tables with
wide data can scroll inside their section.

### Project and state scope

The console matches the exact canonical project directory passed as the
positional project, `--project` or `--cwd`. It reads `state.db` from the state
directory resolved by the same trusted config (including `--config`) and
environment as the CLI. Start it in, or point it at, the project whose daemon
ran the workflow, with the same state directory and socket. A different project
or state directory shows an honest scoped empty or not-found state; it never
borrows runs from another scope. The socket is used only for the optional
daemon-liveness probe; persisted data comes from the read-only SQLite file.

`GET /api/runs` keeps its default newest-by-creation contract. Add
`?status=running` (or `active=running`) to run one bounded SQL query with the
project scope and status predicate before the limit. That is how an old running
execution is found behind more than 100 newer historical rows without changing
the default list or the run-detail route.

## Harness integration

Expose two optional imported integration modules from the UI package (subpaths `/orca` and `/deepseek-harness`). UI module contract: `id: string`, `title: string`, optional `section?: PresentationSection` and a trusted server-side `load(context)` returning a bounded serializable projection. The context provides a fixed managed project directory and the UI URL. Orca exposes workspace/open instructions and a safe command or documented link for the local web UI. DeepSeek Harness exposes a documented opt-in Cordis/tool or adapter entry for accessing the read-only UI without changing the user profile. Where the installed harness lacks a verified capability, return an explicit unavailable state. Neither integration is an alternate agent execution route. Run adapter tests with controlled fixtures and a smoke check against each available host interface.

The host-native Cordis entry is `@nones/agentflow-ui/deepseek-harness/plugin`.
It registers the `agentflow_ui` tool against a fixed loopback URL supplied by
the operator's patch overlay. See [harness setup](../apps/web-ui/src/harnesses/README.md).

## Acceptance

- Both existing daemons and existing strategy implementations work without presentation metadata.
- A custom strategy and an imported UI module render configuration-driven sections.
- Working history navigation, board detail and activity filtering are covered by tests. The additive running filter is tested against a run older than 100 newer history rows. Unauthorized origins, unsupported/mutating HTTP calls and secret/history redaction are tested.
- Verify the packaged UI starts from an isolated Bun consumer and renders with real demo fixtures and a connected local daemon. Exercise run selection, goals, agent history, task detail, artifacts and module sections in a real browser at 320, 390, 768, 1024, 1440 and 2560 CSS pixels. Check keyboard navigation, deep links and that selection survives a resize.
- Run workspace formatting, import rules, builds, typechecking, tests, and package smoke checks. Keep release/publication separate from implementation delivery.
