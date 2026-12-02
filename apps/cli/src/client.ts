import { CliError } from "./errors";
import type { ClientLike } from "./types";

export interface ConnectClientOptions {
  socketPath: string;
}

export async function connectClient(
  options: ConnectClientOptions,
): Promise<ClientLike> {
  let core: Record<string, unknown>;
  try {
    core = (await import("@nones/agentflow-core")) as Record<string, unknown>;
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
    if (!client || typeof client !== "object") {
      throw new Error("createClient returned no client");
    }
    return client as ClientLike;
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
