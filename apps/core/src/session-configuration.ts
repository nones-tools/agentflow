import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { AgentFlowError } from "./errors";
import type { AgentSpec, Profile, SessionConfiguration } from "./types";

const CONTEXT_BYTES = 64 * 1024;
const MAX_PATHS = 32;

function paths(
  agent: AgentSpec,
  profile: Profile,
  key: "skillDirectories" | "contextFiles",
) {
  const values = agent.settings?.[key] ?? profile.settings[key];
  if (values === undefined) return [];
  if (
    !Array.isArray(values) ||
    values.length > MAX_PATHS ||
    values.some((value) => typeof value !== "string" || value.trim() === "")
  ) {
    throw new AgentFlowError(
      "validation",
      `${key} must contain at most ${MAX_PATHS} paths`,
    );
  }
  return [...new Set(values.map((value) => resolve(agent.cwd, value)))];
}

export async function configureSession(
  agent: AgentSpec,
  profile: Profile,
  moduleSession?: SessionConfiguration,
): Promise<SessionConfiguration | undefined> {
  const directories = paths(agent, profile, "skillDirectories");
  const files = paths(agent, profile, "contextFiles");
  if (directories.length === 0 && files.length === 0) return moduleSession;

  for (const directory of directories) {
    const info = await stat(directory).catch(() => undefined);
    if (!info?.isDirectory())
      throw new AgentFlowError(
        "validation",
        `skill directory is unavailable: ${directory}`,
      );
  }
  const texts =
    directories.length === 0
      ? []
      : [
          "Additional skill directories. Read the applicable SKILL.md from these directories before using that skill.",
          ...directories.map((directory) => `- ${JSON.stringify(directory)}`),
        ];
  let remaining = CONTEXT_BYTES;
  for (const path of files) {
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile())
      throw new AgentFlowError(
        "validation",
        `context file is unavailable: ${path}`,
      );
    const bytes = await Bun.file(path)
      .slice(0, remaining + 1)
      .arrayBuffer();
    if (info.size > remaining || bytes.byteLength > remaining) {
      throw new AgentFlowError(
        "validation",
        "additional context exceeds 64 KiB",
      );
    }
    remaining -= bytes.byteLength;
    texts.push(
      `Additional context from ${JSON.stringify(path)}\n${new TextDecoder().decode(bytes)}`,
    );
  }

  return {
    ...moduleSession,
    instructions: [moduleSession?.instructions, texts.join("\n\n")]
      .filter(Boolean)
      .join("\n\n"),
  };
}
