---
name: agentflow-beads
description: Use the optional AgentFlow Beads module with OpenCode agents. Enable read or write operations for a specific local Beads board, link tasks to AgentFlow runs, and inspect task state as an operator.
---

# AgentFlow Beads

Confirm the target repository already has a Beads workspace. Use its absolute path for `cwd`. Start the configured local OpenCode server through a Bun script when agents need board access.

```ts
import { startServer } from "@nones/agentflow/server";
import { createBeadsModule } from "@nones/agentflow-beads";

await startServer({
  modules: [createBeadsModule({ cwd: "/path/to/repository" })],
});
```

- Leave `write` unset for `beads.ready` and `beads.show`. Add `write: true` when the assignment requires agents to claim, update, close, or unblock tasks.
- Give agents the issue ID and evidence expected from their task. Ask agents to use module calls. The attached session instruction gives them the action format and enabled operations.
- Request one operation per model reply. For example, `{"agentflowTool":{"name":"beads.show","arguments":{"id":"example-123"}}}`. Let the module result arrive in the same session before asking for the next operation or final output. Keep artifact replies separate from module action replies.
- Install `@nones/agentflow-beads` only when board access is needed. The human-facing `agentflow board` command uses the package installed in the target project and works separately from module registration in the daemon.

## Verify as an operator

```sh
agentflow board ready --cwd /path/to/repository
agentflow board show example-123 --cwd /path/to/repository
agentflow board linked --run <run-id> --agent <agent-id> --cwd /path/to/repository
agentflow board claim example-123 --run RUN_ID --agent AGENT_ID --cwd /path/to/repository
```

Use `agentflow board --help` for the installed version's options. Inspect the result of the run before closing a task. When removing a blocker, identify the exact dependency and record the reason.
