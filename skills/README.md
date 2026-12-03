# Install AgentFlow skills

Copy the chosen skill directory, including its `references/` directory if present, into your agent's skill directory. Use a checkout or release matching your installed AgentFlow packages.

| Skill                                           | Use it to                                                                               |
| ----------------------------------------------- | --------------------------------------------------------------------------------------- |
| [agentflow](agentflow/SKILL.md)                 | Author and operate workflows with Codex or OpenCode, follow runs and retrieve artifacts |
| [agentflow-beads](agentflow-beads/SKILL.md)     | Enable the Beads module or operate the local board as a human                           |
| [agentflow-modules](agentflow-modules/SKILL.md) | Add and test custom session-scoped module operations                                    |

For example, from the AgentFlow checkout, install the workflow skill for the
current user or use the same structure under the consumer project's
`.agents/skills/`.

```sh
mkdir -p ~/.agents/skills
cp -R skills/agentflow ~/.agents/skills/
```

`agentflow skill install` copies the release-matched skills from the installed
CLI into the paths each tool discovers, so no network request is needed. It
skips identical files and protects files you edited after install (`--replace`
first writes a backup); it records checksums and the installed version in a
manifest under the local state `skills/` directory. The repository spec is
[docs/specs/workflow-operations/distribution.md](../docs/specs/workflow-operations/distribution.md).

Use the skill directory supported by your agent if it uses a different location. Ask the agent to use the skill by name and describe the task. Skills provide instructions. Install AgentFlow and configure a
Codex or OpenCode profile before running a workflow.

## Upgrading from the old name

Earlier releases shipped the authoring skill as `opencode-workflows`. Its new
name is `agentflow`, because the instructions now cover both supported
providers. The packaged descriptor ships only `agentflow`; there is no alias.

Install the renamed skill where you installed the old one:

```sh
agentflow skill install agentflow --target codex --scope user
agentflow skill install agentflow --target opencode --scope user
```

The installer does not delete the old `opencode-workflows` directory
automatically. That directory may contain local edits, and automatic removal
would be destructive. Review it and delete it manually after confirming the
renamed skill works. `--replace` applies only to files managed under the
selected skill; it is not a reason to overwrite the legacy directory.

Contributors: a public package, module, CLI or configuration change must update every affected skill here in the same change. Run the local skill validator for each changed skill directory.
