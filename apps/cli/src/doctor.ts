import { access } from "node:fs/promises";
import { connectClient, closeClient } from "./client";
import {
  assertShortSocketPath,
  profileSummaries,
  resolveDefaultProfile,
  resolveSocketPath,
  resolveStateDir,
  type CliConfig,
  type Env,
} from "./config";
import { composeProviders } from "./compose";
import type { ClientLike } from "./types";

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail: string;
}

export interface DoctorResult {
  ok: boolean;
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  config: CliConfig;
  configPath?: string;
  cwd?: string;
  env?: Env;
  profile?: string;
  socket?: string;
  requireServer?: boolean;
  noProvider?: boolean;
  connect?: (options: { socketPath: string }) => Promise<ClientLike>;
  providers?: typeof composeProviders;
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? Bun.env;
  const checks: DoctorCheck[] = [];

  checks.push({
    name: "config",
    status: "ok",
    detail: options.configPath ?? "<defaults>",
  });

  const profileIds = Object.keys(options.config.profiles).sort();
  checks.push({
    name: "profiles",
    status: profileIds.length > 0 ? "ok" : "fail",
    detail:
      profileIds.length > 0
        ? `${profileIds.length} configured: ${profileIds.join(", ")}`
        : "no profiles configured",
  });

  let defaultProfile: string | undefined;
  try {
    defaultProfile = resolveDefaultProfile(options.config, {
      flag: options.profile,
      env,
    });
    checks.push({
      name: "default-profile",
      status: defaultProfile ? "ok" : "fail",
      detail: defaultProfile ?? "no default profile",
    });
  } catch (error) {
    checks.push({
      name: "default-profile",
      status: "fail",
      detail: message(error),
    });
  }

  const stateDir = resolveStateDir(options.config, { cwd, env });
  const socketPath = resolveSocketPath(options.config, {
    cwd,
    env,
    flag: options.socket,
  });

  try {
    assertShortSocketPath(socketPath);
    checks.push({ name: "socket-path", status: "ok", detail: socketPath });
  } catch (error) {
    checks.push({
      name: "socket-path",
      status: "fail",
      detail: message(error),
    });
  }

  const connect = options.connect ?? connectClient;
  let client: ClientLike | undefined;
  try {
    client = await connect({ socketPath });
    await client.runs();
    checks.push({
      name: "socket",
      status: "ok",
      detail: `connected to ${socketPath}`,
    });
  } catch (error) {
    checks.push({
      name: "socket",
      status: options.requireServer ? "fail" : "warn",
      detail: message(error),
    });
  } finally {
    await closeClient(client);
  }

  try {
    const info = await Bun.file(stateDir).stat();
    if (!info.isDirectory()) {
      checks.push({
        name: "state-dir",
        status: "fail",
        detail: `${stateDir} is not a directory`,
      });
    } else {
      await access(stateDir);
      checks.push({ name: "state-dir", status: "ok", detail: stateDir });
    }
  } catch (error) {
    checks.push({
      name: "state-dir",
      status: "warn",
      detail: `${stateDir} is not present (${message(error)})`,
    });
  }

  if (options.noProvider) {
    checks.push({
      name: "provider",
      status: "warn",
      detail: "skipped with --no-provider",
    });
  } else if (profileIds.length === 0) {
    checks.push({
      name: "provider",
      status: "warn",
      detail: "skipped: no profiles",
    });
  } else {
    try {
      const compose = options.providers ?? composeProviders;
      const composition = await compose({
        config: options.config,
        ...(options.configPath ? { configPath: options.configPath } : {}),
        cwd,
        env,
        ...(options.profile ? { profile: options.profile } : {}),
      });
      const failures: string[] = [];
      for (const profileId of profileIds) {
        const profile = composition.profiles[profileId];
        if (!profile) continue;
        const adapter = composition.adapters.get(profile.adapter);
        if (!adapter) {
          failures.push(
            `${profileId}: adapter "${profile.adapter}" is not composed`,
          );
          continue;
        }
        const doctor = adapter.doctor;
        if (typeof doctor !== "function") {
          failures.push(`${profileId}: adapter does not expose doctor()`);
          continue;
        }
        try {
          await doctor.call(adapter, profile);
        } catch (error) {
          failures.push(`${profileId}: ${message(error)}`);
        }
      }
      checks.push({
        name: "provider",
        status: failures.length === 0 ? "ok" : "fail",
        detail:
          failures.length === 0
            ? `${profileIds.length} profile(s) checked`
            : failures.join("; "),
      });
    } catch (error) {
      checks.push({ name: "provider", status: "fail", detail: message(error) });
    }
  }

  const summaries = profileSummaries(options.config, defaultProfile, env);
  checks.push({
    name: "profiles-summary",
    status: "ok",
    detail:
      summaries
        .map((summary) => `${summary.id}=${summary.adapter}`)
        .join(", ") || "none",
  });

  return {
    ok: checks.every((check) => check.status !== "fail"),
    checks,
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error);
}
