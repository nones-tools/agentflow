import { Command, InvalidArgumentError } from "commander";
import { DEFAULT_HOSTNAME, DEFAULT_PORT, serveWebUi } from "./server";
import { isLoopbackHostname } from "./security";
import { UI_VERSION } from "./version";
import type { WebUiHandle } from "./types";

export interface Writer {
  write(text: string): void;
}

export interface WebUiCliDeps {
  serve?: typeof serveWebUi;
  stdout?: Writer;
  stderr?: Writer;
  version?: string;
}

export interface ParsedWebUiArgs {
  projectDir?: string;
  configPath?: string;
  port: number;
  hostname: string;
  demo: boolean;
  json: boolean;
  help: boolean;
  version: boolean;
}

/**
 * `agentflow-ui [project] [--config path] [--port n] [--demo]`
 *
 * The project, config and port are fixed for the process lifetime. The
 * browser cannot change any of them.
 */
export async function runWebUiCli(
  argv: readonly string[],
  deps: WebUiCliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  let parsed: ParsedWebUiArgs;
  try {
    parsed = parseWebUiArgs(argv);
  } catch (error) {
    stderr.write(
      `agentflow-ui: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    stderr.write("run agentflow-ui --help\n");
    return 2;
  }

  const version = deps.version ?? UI_VERSION;
  if (parsed.help) {
    stdout.write(renderHelp(version));
    return 0;
  }
  if (parsed.version) {
    stdout.write(`agentflow-ui ${version}\n`);
    return 0;
  }

  const serve = deps.serve ?? serveWebUi;
  let handle: WebUiHandle;
  try {
    handle = await serve({
      ...(parsed.projectDir === undefined
        ? {}
        : { projectDir: parsed.projectDir }),
      ...(parsed.configPath === undefined
        ? {}
        : { configPath: parsed.configPath }),
      port: parsed.port,
      hostname: parsed.hostname,
      demo: parsed.demo,
    });
  } catch (error) {
    stderr.write(
      `agentflow-ui: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }

  const health = `${handle.url}/api/health`;
  if (parsed.json) {
    stdout.write(
      `${JSON.stringify({
        url: handle.url,
        health,
        port: handle.port,
        project: handle.project,
        demo: handle.demo,
        readOnly: true,
      })}\n`,
    );
  } else {
    const mode = handle.demo
      ? "demo (not operational)"
      : "operational (read-only)";
    stdout.write(`agentflow-ui ${version}\n`);
    stdout.write(`listening  ${handle.url}\n`);
    stdout.write(`health     ${health}\n`);
    stdout.write(`project    ${handle.project}\n`);
    stdout.write(`mode       ${mode}\n`);
  }

  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
  await new Promise<void>((resolve) => {
    let closed = false;
    const stop = () => {
      if (closed) return;
      closed = true;
      for (const signal of signals) process.off(signal, stop);
      void handle.close().finally(() => resolve());
    };
    for (const signal of signals) process.on(signal, stop);
  });
  return 0;
}

export function parseWebUiArgs(argv: readonly string[]): ParsedWebUiArgs {
  const command = new Command("agentflow-ui")
    .exitOverride()
    .configureOutput({ writeOut: () => undefined, writeErr: () => undefined })
    .helpOption(false)
    .allowExcessArguments(false)
    .argument("[project]")
    .option("--project <directory>")
    .option("--cwd <directory>")
    .option("--config <path>")
    .option("--port <n>", "loopback port", parsePort, DEFAULT_PORT)
    .option("--host <addr>", "loopback host", parseHost, DEFAULT_HOSTNAME)
    .option("--demo", "use fixture data", false)
    .option("--json", "print JSON startup metadata", false)
    .option("-h, --help", "show help", false)
    .option("-v, --version", "show package version", false)
    .parse([...argv], { from: "user" });

  const { project, cwd, config, host, port, demo, json, help, version } =
    command.opts<
      Omit<ParsedWebUiArgs, "hostname" | "projectDir" | "configPath"> & {
        project?: string;
        cwd?: string;
        config?: string;
        host: string;
      }
    >();
  const projects = [command.args[0], project, cwd].filter(
    (value): value is string => value !== undefined,
  );
  if (projects.length > 1)
    throw new Error(
      "choose one of a positional project directory, --project or --cwd",
    );
  if (projects[0] === "" || config === "")
    throw new Error("project and config paths must be non-empty");
  return {
    projectDir: projects[0],
    configPath: config,
    hostname: host,
    port,
    demo,
    json,
    help,
    version,
  };
}

function parsePort(value: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value))
    throw new InvalidArgumentError("use a non-negative integer");
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port > 65_535)
    throw new InvalidArgumentError("use a port between 0 and 65535");
  return port;
}

function parseHost(value: string): string {
  if (!isLoopbackHostname(value))
    throw new InvalidArgumentError("use a loopback address");
  return value;
}

function renderHelp(version: string): string {
  return `agentflow-ui ${version}

Usage:
  agentflow-ui [project] [--config <path>] [--port <n>] [--demo]

Local, read-only browser console for AgentFlow. It uses the selected project's
trusted AgentFlow config, persisted runs and local board. Only loopback is
bound; browser requests cannot choose a project, config, command or module.

Options:
  --project <dir>   managed project directory (--cwd is an alias)
  --config <path>   explicit AgentFlow config (trust still applies)
  --port <n>        loopback port (default ${DEFAULT_PORT}; 0 chooses a free port)
  --host <addr>     loopback address (default ${DEFAULT_HOSTNAME})
  --demo            explicit fixture mode, visibly marked in the UI
  --json            print one startup JSON line and keep serving
  -h, --help        show this help
  -v, --version     show the package version

Endpoints:
  GET /api/health
  GET /api/bootstrap
  GET /api/runs
  GET /api/runs?status=running
  GET /api/runs/:runId
  GET /api/runs/:runId/activity?after=&limit=
  GET /api/runs/:runId/tasks?agent=&limit=
  GET /api/runs/:runId/agents/:agentId/history?after=&limit=
  GET /api/board
  GET /api/board/:issueId
  GET /api/modules/:moduleId
`;
}
