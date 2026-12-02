---
name: opencode-workflows
description: Author and operate local AgentFlow scripts in Bun JavaScript or TypeScript. Use for OpenCode workflows with concurrent waves, long-running goals, task assignment in Beads, or extracting declared artifacts.
---

# OpenCode workflows

Use the `agentflow` command from `@nones/agentflow` and its local server. Run `agentflow --help` and consult [the authoring guide](references/authoring.md) before generating scripts. Bun loads TypeScript or JavaScript directly. The local server receives commands and persists their results.

Install and register only the providers, strategies and modules the workflow
uses. Set `providers` and `strategies` in trusted TS/JS config. In the script,
import the strategy and pass the object to `flow.start({ strategy, input })`.
For a custom CLI or host application, use `@nones/agentflow-core` directly.

For a new project, use `agentflow init --dry-run` to preview files and
`agentflow init` to scaffold the project. Read `.agentflow/AGENTS.md` and the
project config before writing a workflow. Preserve existing project instructions
and trust a generated TS or JS config after reviewing it.

1. Choose an existing OpenCode profile with `agentflow providers` and run `agentflow doctor --profile PROFILE`. Set model and permissions to the selected workspace's approved settings.
2. To give agents Beads access, pass `modules: [createBeadsModule({ cwd })]` to `startServer` in a trusted server bootstrap. Add `write: true` to the module options when the assignment requires agents to update the board. Module instructions and guards attach per native session. Omit the module for runs that do not need Beads.
3. Build each agent's prompt around the concrete assignment, permitted directory, owned files, expected output and acceptance checks. Use separate worktrees for agents that edit overlapping code.
4. Group work by dependency. Independent agents share a wave. Later work can be appended after reviewing earlier results. Use the goal strategy for an agent expected to keep working towards an explicit criterion in the same session.
5. Save the run ID. Use `status`, `watch`, or `attach` to follow it. Send corrections to the original agent ID. A run can be idle and still accept work. Seal once no new work is expected.
6. Declare machine-readable outputs in the script. Read them with `agentflow output`; confirm verification before closing linked Beads issues.

## Select models by profile

Run `agentflow models --profile <id>` to discover the IDs the configured
provider exposes. Use `--all` when comparing profiles. Use a configured
profile model, including its provider-specific default, unless the user
explicitly asks for a different model. For that override, choose an exact
catalogue ID and set `agent.model` in the script. When the profile leaves the
model unset, choose a catalogue entry appropriate for the task and capability
requirements. Use exact IDs, including the provider prefix for OpenCode.
If the catalogue is unavailable, report it and keep any valid explicit
selection. Avoid substituting a similar display name or an unrequested model.

Keep one adapter per run. A Codex planner and reviewer can surround an OpenCode
workflow by starting separate runs from one Bun script. Use a goal strategy
inside the worker wave to give each agent its own completion criterion. Pass
only the task and the evidence it needs. Keep gateway profiles, credential
references and model IDs in the user's configuration.

Use `goalAgent(input)` from `@nones/agentflow-strategy-goal` for a goal within
a wave and register `goalStrategy` alongside `workflowStrategy`. If the
project config provides `subagents`, use the appropriate
`preset` on the agent spec. `agentDefaults` applies to all agents and script
fields override inherited settings. Read results from the typed `run.agents`
snapshots; a result may be absent until the agent has run.

When AIRun and OpenCode Go are both configured, use separate OpenCode profiles.
Pick a profile per agent based on the task, tool requirements and where its
data may be sent. Agents using different OpenCode profiles can share a wave.
For example, use the configured Codex Sol profile to plan and review, use an
AIRun profile for approved corporate work, and use the configured Go Flash
profile for eligible parallel checks. Respect each profile's configured model.

## Long-lived runs

Newer CLI builds add operations for long runs. Confirm each with
`agentflow <command> --help` before using it; if it is not listed, use the
commands above.

- Name the run when you start it: `agentflow run ./review.ts --name review-main`.
  A name the script supplies wins over `--name`. Keep the run ID for anything
  that mutates state; resolve a name only for read-only commands, and stop if it
  is ambiguous.
- Read before acting: `agentflow inspect <run-or-name>` shows phases, rounds and
  steps. Read status counts explicitly — `succeeded`, `failed`, `paused`,
  `blocked`, `skipped`, `cancelled`, `interrupted`. A total is not a success
  count.
- Diagnose with `agentflow logs <run> --agent <id> --level error`. Prefer
  `--json` and record the last cursor so a reconnect resumes exactly.
- Pause a whole run with `agentflow stop <run>`; it drains admitted steps and
  survives a daemon restart. Continue it later with `agentflow continue <run>`.
  A cancelled run is terminal; there is no continue for it.
- Before trusting a resumed run, check `inspect` for any `interrupted` or
  `blocked` step and read the `logs` restart entries. Unknown effects are not
  retried automatically; they need an explicit decision with recorded evidence.
  Never issue a retry just because a step looks stuck.
- If an executable project `.ts`/`.js` config is auto-discovered, trust it with
  `agentflow config trust [path]` before running. Editing it invalidates the
  trust.
- Skills from the installed package can be refreshed with
  `agentflow skill install <name> --target opencode --scope user`.
  Do not hand-edit installed skill files; edited files are protected and need
  `--replace` plus a backup.

Apply the data boundaries of the selected provider and workspace to each prompt. The CLI's completion signal represents the strategy result. Verify real changes and deliverables separately.
