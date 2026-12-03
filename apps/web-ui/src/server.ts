import { resolve } from "node:path";
import type { Server } from "bun";
import type { CliConfig } from "@nones/agentflow";
import { ConfigError } from "@nones/agentflow";
import { AssetSource, defaultWebRoot } from "./assets";
import { WebUiApi, probeDaemon } from "./api";
import { loadWebUiConfig } from "./config";
import { createDemo, type DemoData } from "./fixtures";
import { isLoopbackHostname } from "./security";
import { UI_VERSION } from "./version";
import type { ServeWebUiOptions, WebUiHandle, WebUiRuntime } from "./types";

export const DEFAULT_PORT = 4321;
export const DEFAULT_HOSTNAME = "127.0.0.1";

export interface PreparedWebUi {
  runtime: WebUiRuntime;
  api: WebUiApi;
  assets: AssetSource;
  demo?: DemoData;
}

/**
 * Prepare config, persistence paths, presentation and modules without opening
 * a socket. Embedders and tests can use this directly; `serveWebUi` wraps it in
 * a loopback Bun server.
 */
export async function createWebUi(
  options: ServeWebUiOptions = {},
): Promise<PreparedWebUi> {
  const hostname = options.hostname ?? DEFAULT_HOSTNAME;
  if (!isLoopbackHostname(hostname)) {
    throw new ConfigError(
      `agentflow-ui only binds loopback, not ${JSON.stringify(hostname)}`,
    );
  }
  const port = normalizePort(options.port);
  const projectDir = resolve(
    options.projectDir ?? options.cwd ?? process.cwd(),
  );
  const now = options.now ?? Date.now;
  const version = options.version ?? UI_VERSION;
  const webRoot = options.webRoot ?? defaultWebRoot();
  const assets = new AssetSource(webRoot);
  await assets.prepare();

  if (options.demo === true) {
    const demo = createDemo(now());
    const runtime: WebUiRuntime = {
      projectDir,
      url: originFor(hostname, port === 0 ? DEFAULT_PORT : port),
      demo: true,
      version,
      config: { profiles: {} },
      modules: demo.modules,
      now,
      webRoot,
    };
    return {
      runtime,
      api: new WebUiApi({ runtime, assets, demo }),
      assets,
      demo,
    };
  }

  const loaded = await loadWebUiConfig({
    projectDir,
    ...(options.configPath === undefined
      ? {}
      : { configPath: options.configPath }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.loadConfig === undefined
      ? {}
      : { loadConfig: options.loadConfig }),
  });
  const runtime: WebUiRuntime = {
    projectDir,
    url: originFor(hostname, port === 0 ? DEFAULT_PORT : port),
    demo: false,
    version,
    config: loaded.config as CliConfig,
    stateDir: loaded.stateDir,
    ...(loaded.socketPath === undefined
      ? {}
      : { socketPath: loaded.socketPath }),
    databasePath: loaded.databasePath,
    modules: loaded.modules,
    ...(options.loadBoard === undefined
      ? {}
      : { loadBoard: options.loadBoard }),
    probeDaemon:
      options.probeDaemon ??
      ((socketPath: string | undefined) =>
        probeDaemon(socketPath).then((state) => state === "online")),
    now,
    webRoot,
  };
  return { runtime, api: new WebUiApi({ runtime, assets }), assets };
}

/** Start the loopback console and return a closeable handle. */
export async function serveWebUi(
  options: ServeWebUiOptions = {},
): Promise<WebUiHandle> {
  const prepared = await createWebUi(options);
  const hostname = options.hostname ?? DEFAULT_HOSTNAME;
  const port = normalizePort(options.port);
  const server = Bun.serve({
    hostname,
    port,
    development: false,
    fetch(request, bunServer) {
      const actualPort = bunServer.port ?? port;
      const origin = originFor(hostname, actualPort);
      // The API reads this through the runtime for module contexts; it is set
      // before the first request can be dispatched.
      prepared.runtime.url = origin;
      return prepared.api.handle(request, origin, actualPort).catch(
        () =>
          new Response(
            JSON.stringify({ ok: false, error: "internal server error" }),
            {
              status: 500,
              headers: { "content-type": "application/json; charset=utf-8" },
            },
          ),
      );
    },
  });
  const actualPort = server.port ?? port;
  const url = originFor(hostname, actualPort);
  prepared.runtime.url = url;
  return {
    url,
    hostname,
    port: actualPort,
    project: prepared.runtime.projectDir,
    demo: prepared.runtime.demo,
    server: server as Server<unknown>,
    config: prepared.runtime.config,
    close: async () => {
      await server.stop(true);
    },
  };
}

function normalizePort(value: number | undefined): number {
  if (value === undefined) return DEFAULT_PORT;
  if (!Number.isSafeInteger(value) || value < 0 || value > 65_535) {
    throw new ConfigError("port must be an integer between 0 and 65535");
  }
  return value;
}

function originFor(hostname: string, port: number): string {
  const host =
    hostname.includes(":") && !hostname.startsWith("[")
      ? `[${hostname}]`
      : hostname;
  return `http://${host}:${port}`;
}
