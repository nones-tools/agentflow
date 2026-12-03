import { defineConfig } from "@nones/agentflow";
import {
  createShellHandler,
  shellStrategy,
} from "@nones/agentflow-strategy-shell";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

export default defineConfig({
  strategies: [workflowStrategy, shellStrategy],
  handlers: [
    createShellHandler({
      name: "bun.version",
      argv: [process.execPath, "--version"],
    }),
    createShellHandler({
      name: "version.ready",
      argv: [
        process.execPath,
        "-e",
        'const inputs = JSON.parse(await Bun.stdin.text()); console.log(inputs["probe/version"].data.stdout.trim());',
      ],
      stdin: "upstream",
    }),
  ],
});
