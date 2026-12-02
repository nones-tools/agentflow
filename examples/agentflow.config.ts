import { defineConfig } from "@nones/agentflow";
import { createCodexAdapter } from "@nones/agentflow-codex";
import { createOpenCodeAdapter } from "@nones/agentflow-opencode";

const openCodeAuth = "AGENTFLOW_OPENCODE_AUTH";
const resolveCredential = (reference: string) =>
  reference === openCodeAuth ? Bun.env[openCodeAuth] : undefined;
const openCodeConnection = {
  adapter: "opencode",
  endpoint: Bun.env.AGENTFLOW_OPENCODE_ENDPOINT ?? "http://127.0.0.1:4096",
  ...(Bun.env[openCodeAuth] === undefined
    ? {}
    : {
        auth: { type: "header", name: "Authorization", ref: openCodeAuth },
      }),
  maxConcurrent: 3,
};
const airunModel = Bun.env.AGENTFLOW_AIRUN_MODEL;

export default defineConfig({
  providers: [
    createCodexAdapter(),
    createOpenCodeAdapter({ resolveCredential }),
  ],
  defaultProfile: "worker",
  profiles: {
    orchestrator: {
      adapter: "codex",
      model: Bun.env.AGENTFLOW_CODEX_MODEL,
      settings: { sandbox: "read-only", approvalPolicy: "never" },
    },
    worker: {
      ...openCodeConnection,
      model: Bun.env.AGENTFLOW_WORKER_MODEL,
    },
    ...(airunModel
      ? { airun: { ...openCodeConnection, model: airunModel } }
      : {}),
  },
});
