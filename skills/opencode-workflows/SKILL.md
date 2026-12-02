---
name: opencode-workflows
description: Author and operate local AgentFlow scripts in Bun JavaScript or TypeScript. Use for OpenCode workflows with concurrent waves, long-running goals, task assignment in Beads, or extracting declared artifacts.
---

# OpenCode workflows

Use the `agentflow` command from `@nones/agentflow` and its local server. Run `agentflow --help` and consult [the authoring guide](references/authoring.md) before generating scripts. Bun loads TypeScript or JavaScript directly. The local server receives commands and persists their results.

1. Choose an existing OpenCode profile with `agentflow providers` and run `agentflow doctor --profile PROFILE`. Set model and permissions to the selected workspace's approved settings.
2. To give agents Beads access, pass `modules: [createBeadsModule({ cwd })]` to `startServer` in a trusted server bootstrap. Add `write: true` to the module options when the assignment requires agents to update the board. Module instructions and guards attach per native session. Omit the module for runs that do not need Beads.
3. Build each agent's prompt around the concrete assignment, permitted directory, owned files, expected output and acceptance checks. Use separate worktrees for agents that edit overlapping code.
4. Group work by dependency. Independent agents share a wave. Later work can be appended after reviewing earlier results. Use the goal strategy for an agent expected to keep working towards an explicit criterion in the same session.
5. Save the run ID. Use `status`, `watch`, or `attach` to follow it. Send corrections to the original agent ID. A run can be idle and still accept work. Seal once no new work is expected.
6. Declare machine-readable outputs in the script. Read them with `agentflow output`; confirm verification before closing linked Beads issues.

Apply the data boundaries of the selected provider and workspace to each prompt. The CLI's completion signal represents the strategy result. Verify real changes and deliverables separately.
