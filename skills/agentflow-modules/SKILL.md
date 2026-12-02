---
name: agentflow-modules
description: Build and verify an opt-in AgentFlow server module for Bun and OpenCode. Use when implementing a custom namespaced operation, module instructions, trusted server bootstrap, or same-session module result handling.
---

# Author an AgentFlow module

Define the module in trusted Bun code. Give it a unique lowercase ID, concise `instructions`, and namespaced `operations`. Pass the object to `startServer({ modules: [...] })` or core `serve`. Test startup both with the module and with the option omitted.

```ts
import { startServer } from "@nones/agentflow/server";
import type { AgentFlowModule } from "@nones/agentflow-core";

const runInfo: AgentFlowModule = {
  id: "runinfo",
  instructions: "Use runinfo.current with {} to read the current run ID.",
  operations: [
    {
      name: "runinfo.current",
      handler(args, { runId }) {
        if (
          typeof args !== "object" ||
          args === null ||
          Object.keys(args).length > 0
        ) {
          throw new Error("runinfo.current expects empty arguments");
        }
        return { runId };
      },
    },
  ],
};

await startServer({ modules: [runInfo] });
```

Use `{"agentflowTool":{"name":"runinfo.current","arguments":{}}}` as the action in a test. Verify `module.tool_call` and `module.tool_result`, then check the next turn uses the same provider session. Keep final artifacts outside the action reply.

Validate model arguments explicitly and use the handler context for the run, agent, turn, workspace and cancellation signal. Return small JSON payloads and keep credentials in the trusted host. If a handler writes external state, account for cancellation and an interrupted call before allowing it to be retried. Add native permission entries only when the enabled provider supports the intended matcher. Use `moduleCallLimit` on the server when the workflow calls for a per-agent cap.
