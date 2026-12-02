/**
 * Programmatic daemon bootstrap.
 *
 * The CLI `serve` command is the normal entrypoint; this script shows the same
 * composition from a trusted TS file, including an opt-in Beads module:
 *
 *   bun examples/server.ts examples/agentflow.config.ts /path/to/beads-repo
 *   bun examples/server.ts examples/agentflow.config.ts /path/to/beads-repo --beads-write
 *
 * The config registers the provider adapters and strategies this project uses.
 * With no repository argument no module is passed, so agents get no module
 * instructions, permissions or tools.
 */
import { createBeadsModule } from "@nones/agentflow-beads";
import { startServer } from "@nones/agentflow/server";

const configPath = process.argv[2];
const beadsCwd = process.argv[3];
const write = process.argv.includes("--beads-write");
const modules = beadsCwd ? [createBeadsModule({ cwd: beadsCwd, write })] : [];

const handle = await startServer({
  cwd: process.cwd(),
  ...(configPath === undefined ? {} : { configPath }),
  ...(modules.length === 0 ? {} : { modules }),
});

console.error(
  `agentflow: serving on ${handle.socketPath} (state ${handle.stateDir}, profile ${handle.defaultProfile})`,
);

const shutdown = async () => {
  if (handle.close) await handle.close();
};

process.on("SIGINT", () => {
  void shutdown().finally(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void shutdown().finally(() => process.exit(0));
});
