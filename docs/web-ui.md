# AgentFlow Web UI

The optional `@nones/agentflow-ui` workspace runs a local browser console for AgentFlow. It reuses the CLI configuration, Unix socket, persisted run data and Beads operations. Install and start it separately from the workflow daemon. The first version is an inspector for running and historical work.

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
| `GET /api/runs`                                | Bounded run list scoped to the selected workspace                                |
| `GET /api/runs/:runId`                         | Redacted snapshot, phases/waves, agents and goal progress                        |
| `GET /api/runs/:runId/activity`                | Bounded persisted timeline, failures and diagnostics                             |
| `GET /api/runs/:runId/agents/:agentId/history` | Normalized visible messages, safe tool summaries and optional reasoning counters |
| `GET /api/board`                               | Beads ready tasks through the CLI board API                                      |
| `GET /api/board/:issueId`                      | Read-only CLI board issue, with fixed workspace scope                            |
| `GET /api/runs/:runId/tasks`                   | Tasks linked to the run, optionally filtered by `agent`                          |
| `GET /api/modules/:moduleId`                   | Data for an operator-enabled extension                                           |

Use the existing CLI APIs (`runCli`/board operations and read-side helpers) or Core client/inspection APIs. Respect page limits and omit raw provider thought text, tool arguments, proxy credentials, environment contents and secret-bearing config fields. Distinguish an unavailable module, offline daemon and empty history. Preserve historical inspection through the existing persisted reader where possible. Render safe diagnostics such as model/profile, strategy, status, timestamps, goal turns, artifact states and redacted config. Read-only handlers reject cross-origin requests, bad Host values and mutating methods.

## Operator experience

Create an original compact dark operations console with a run navigator, timeline and agent inspector. Give active, blocked, failed and complete work distinct readable statuses. Provide run filters, historical runs, keyboard-accessible navigable agent and task details, visible conversation history, inspectable configuration and empty/error/loading states. Default refresh is polling with no queued request accumulation. Preserve usable navigation on narrow screens. Fixture or demo data must be explicitly entered and visually marked; operational mode must use real AgentFlow data.

On compact screens, use the Runs, Run and Inspector controls to switch panes. Selecting a run opens its details. Selecting an agent or task opens the inspector. On wider screens, the panes sit side by side. The selected run, agent and task carry across a resize. Tables with wide data can scroll inside their section.

## Harness integration

Expose two optional imported integration modules from the UI package (subpaths `/orca` and `/deepseek-harness`). UI module contract: `id: string`, `title: string`, optional `section?: PresentationSection` and a trusted server-side `load(context)` returning a bounded serializable projection. The context provides a fixed managed project directory and the UI URL. Orca exposes workspace/open instructions and a safe command or documented link for the local web UI. DeepSeek Harness exposes a documented opt-in Cordis/tool or adapter entry for accessing the read-only UI without changing the user profile. Where the installed harness lacks a verified capability, return an explicit unavailable state. Neither integration is an alternate agent execution route. Run adapter tests with controlled fixtures and a smoke check against each available host interface.

The host-native Cordis entry is `@nones/agentflow-ui/deepseek-harness/plugin`.
It registers the `agentflow_ui` tool against a fixed loopback URL supplied by
the operator's patch overlay. See [harness setup](../apps/web-ui/src/harnesses/README.md).

## Acceptance

- Both existing daemons and existing strategy implementations work without presentation metadata.
- A custom strategy and an imported UI module render configuration-driven sections.
- Working history navigation, board detail and activity filtering are covered by tests. Unauthorized origins, unsupported/mutating HTTP calls and secret/history redaction are tested.
- Verify the packaged UI starts from an isolated Bun consumer and renders with real demo fixtures and a connected local daemon. Exercise run selection, goals, agent history, task detail, artifacts and module sections in a real browser at 320, 390, 768, 1024, 1440 and 2560 CSS pixels. Check keyboard navigation, deep links and that selection survives a resize.
- Run workspace formatting, import rules, builds, typechecking, tests, and package smoke checks. Keep release/publication separate from implementation delivery.
