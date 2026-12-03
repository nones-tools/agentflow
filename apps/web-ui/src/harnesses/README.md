# Harness integrations

Both modules are optional `WebUiModule` implementations. Import them from a trusted
AgentFlow UI config; nothing is fetched or selected by a browser request. Neither
module is an agent-execution route.

## Orca

`@nones/agentflow-ui/orca` probes the installed Orca CLI with the fixed command
`orca status --json`. When the runtime is ready, `load(context)` returns the
workspace selector and the documented embedded-browser activation:

```sh
orca tab create --url 'http://127.0.0.1:4321' --worktree 'path:/absolute/project' --focus --json
```

`activateOrca(context)` runs that command with an argument array and no shell. The
default selector is `path:<projectDir>`; pass `worktree` to target a different Orca
workspace. The adapter only opens the loopback AgentFlow UI. It does not launch
agents, edit Orca configuration, or accept command arguments from a browser.

## DeepSeek Harness

`@nones/agentflow-ui/deepseek-harness` is the Bun/TypeScript Web UI module and
probes the installed harness CLI with the fixed command `dsh --version`. The
Cordis tool itself is the self-contained native-JavaScript entry
`@nones/agentflow-ui/deepseek-harness/plugin`, which native Node can load from
`node_modules` without TypeScript type stripping. It registers `agentflow_ui`,
whose operations map to the fixed read-only UI API: `bootstrap`, `runs`, `run`,
`activity`, `history`, `board`, `board_issue`, `tasks` and `module`. Identifiers,
cursors and page sizes are bounded; the tool never accepts a URL, filesystem path,
HTTP method or shell command.

Mount the native-JS entry through a project-local patch overlay, for example:

```yaml
- insert:
    - id: agentflow-ui
      name: "@nones/agentflow-ui/deepseek-harness/plugin"
      config:
        url: http://127.0.0.1:4321
```

```sh
dsh --profile <profile> --patch <overlay-file>
```

The package must already be resolvable from the selected profile. This integration
does not install packages, write `$DSH_HOME`, change credentials, or read DSH
configuration. Operators can also call `createDeepSeekHarnessCordisPlugin({ url })`
from their own project-local plugin. If the harness CLI or UI endpoint is absent,
the module reports an explicit unavailable state.

## Tests

Adapter tests live under `apps/web-ui/test` and use injected command runners and fetch
implementations. They never start Orca, start a DSH profile, open a browser, or
contact a network endpoint.
