import type { Client as CoreClient } from "@nones/agentflow-core";
import { CliError } from "./errors";
import type { ClientLike } from "./types";

export interface ConnectClientOptions {
  socketPath: string;
}

const REQUIRED_CLIENT_METHODS = [
  "start",
  "runs",
  "status",
  "append",
  "send",
  "seal",
  "cancel",
  "resume",
  "limits",
  "output",
] as const satisfies readonly (keyof CoreClient)[];

export async function connectClient(
  options: ConnectClientOptions,
): Promise<ClientLike> {
  let core: typeof import("@nones/agentflow-core");
  try {
    core = await import("@nones/agentflow-core");
  } catch (error) {
    throw new CliError(
      `@nones/agentflow-core is not available: ${message(error)}`,
      {
        code: "RUNTIME",
        hint: "install workspace packages with bun install, then start agentflow serve",
      },
    );
  }

  const createClient = core.createClient;
  if (typeof createClient !== "function") {
    throw new CliError("@nones/agentflow-core does not export createClient", {
      code: "RUNTIME",
    });
  }

  try {
    const client = await createClient({ socketPath: options.socketPath });
    assertClientLike(client);
    return client;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(
      `cannot connect to local AgentFlow daemon at ${options.socketPath}: ${message(error)}`,
      {
        code: "RUNTIME",
        hint: "start it with `agentflow serve` or pass the correct --socket",
      },
    );
  }
}

/**
 * Validate the core client surface before the rest of the CLI relies on it.
 * Snapshot shapes are validated separately by the flow facade.
 */
function assertClientLike(client: CoreClient): void {
  for (const method of REQUIRED_CLIENT_METHODS) {
    if (typeof client[method] !== "function") {
      throw new CliError(
        `@nones/agentflow-core client does not implement ${method}()`,
        {
          code: "RUNTIME",
          hint: "install matching @nones/agentflow-core and @nones/agentflow versions",
        },
      );
    }
  }
}

export async function closeClient(
  client: ClientLike | undefined,
): Promise<void> {
  if (!client || typeof client.close !== "function") return;
  try {
    await client.close();
  } catch {
    // A closed client never cancels admitted work. Closing errors are not
    // useful enough to mask the command's real result.
  }
}

function message(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}
