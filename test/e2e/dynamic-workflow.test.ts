import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

const root = new URL("../../", import.meta.url);
const cli = new URL("apps/cli/src/main.ts", root).pathname;
const config = new URL("examples/shell.config.ts", root).pathname;
const script = new URL("examples/parallel-operations.ts", root).pathname;

interface ServiceRecord {
  socketPath: string;
  stateDir: string;
}

async function startRecord(child: {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
}): Promise<ServiceRecord> {
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  try {
    while (!output.includes("\n")) {
      const item = await reader.read();
      if (item.done) {
        const stderr = await new Response(child.stderr).text();
        throw new Error(`Missing daemon startup record: ${stderr}`);
      }
      output += decoder.decode(item.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(output.split("\n")[0] ?? "");
}

test("isolated daemons expose parallel shell runs and logs by operation ID", async () => {
  const directory = await mkdtemp("/tmp/af-dynamic-");
  const firstBoard = join(directory, "first");
  const secondBoard = join(directory, "second");
  const binDir = join(directory, "bin");
  await Promise.all([
    mkdir(join(firstBoard, ".beads"), { recursive: true }),
    mkdir(join(secondBoard, ".beads"), { recursive: true }),
    mkdir(binDir),
  ]);
  const bd = join(binDir, "bd");
  await Bun.write(
    bd,
    `#!/bin/sh
[ "$1" = --sandbox ] && shift
case "$1" in
  where) printf '{"beads_dir":"%s/.beads"}\\n' "$PWD" ;;
  ready) printf '[{"id":"%s-1","status":"open"}]\\n' "$(basename "$PWD")" ;;
  *) exit 2 ;;
esac
`,
  );
  await chmod(bd, 0o700);
  const env = {
    PATH: `${binDir}:${Bun.env.PATH}`,
    AGENTFLOW_HOME: directory,
    AGENTFLOW_FIRST_BOARD: firstBoard,
    AGENTFLOW_SECOND_BOARD: secondBoard,
    TMPDIR: directory,
  };
  const entry = [process.execPath, "--no-env-file", cli, "--config", config];
  const startDaemon = (args: string[]) =>
    Bun.spawn([...entry, "serve", "--compact", ...args], {
      cwd: directory,
      env,
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(35_000),
    });
  const daemons = [startDaemon(["--isolate"]), startDaemon(["--isolate"])];

  const command = async (server: ServiceRecord, args: string[]) => {
    const child = Bun.spawn(
      [
        ...entry,
        "--socket",
        server.socketPath,
        "--state-dir",
        server.stateDir,
        ...args,
      ],
      {
        cwd: directory,
        env,
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(25_000),
      },
    );
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exit !== 0) throw new Error(`${args[0]} failed: ${stderr}`);
    return { data: JSON.parse(stdout), stderr };
  };
  try {
    const [first, second] = await Promise.all(daemons.map(startRecord));
    if (!first || !second) throw new Error("Expected two startup records");
    expect(first.socketPath).not.toBe(second.socketPath);
    expect(first.stateDir).not.toBe(second.stateDir);

    const [{ data: invocation, stderr }, { data: plainOutput }] =
      await Promise.all([
        command(first, ["run", script, "--service-info", "--debug"]),
        command(second, ["run", script]),
      ]);
    expect(stderr).toContain("invocation");
    expect(invocation.result).toHaveLength(2);
    expect(plainOutput).toHaveLength(2);
    expect(
      invocation.result.map((item: { ready: string[] }) => item.ready),
    ).toEqual([["first-1"], ["second-1"]]);
    expect(
      new Set(invocation.result.map((item: { id: string }) => item.id)).size,
    ).toBe(2);
    expect(invocation.runIds).toHaveLength(2);

    const { data: secondRuns } = await command(second, ["runs"]);
    expect(secondRuns.map((run: { id: string }) => run.id).sort()).toEqual(
      plainOutput.map((item: { id: string }) => item.id).sort(),
    );

    const { data: status } = await command(first, [
      "status",
      invocation.result[0].id,
    ]);
    const shell = status.waves[0].steps[0];
    expect(shell.data.stdout.trim()).toBe(Bun.version);
    expect(status.waves[1].hole).not.toBe(true);
    expect(status.waves[1].steps[0].status).toBe("succeeded");
    expect(status.waves[1].steps[0].data.stdout.trim()).toBe(Bun.version);

    const { data: all } = await command(first, [
      "logs",
      invocation.invocationId,
      "--json",
    ]);
    expect(
      new Set(all.records.map((entry: { runId: string }) => entry.runId)),
    ).toEqual(new Set(invocation.runIds));

    const { data: operation } = await command(first, [
      "logs",
      shell.attemptId,
      "--json",
    ]);
    expect(operation.records.length).toBeGreaterThan(0);
    expect(
      operation.records.every(
        (entry: { waveId?: string; runId: string }) =>
          entry.waveId === "probe" && entry.runId === status.id,
      ),
    ).toBe(true);

    const original = daemons[0];
    if (!original) throw new Error("Expected the original daemon");
    original.kill();
    await original.exited;
    const restarted = startDaemon([
      "--socket",
      first.socketPath,
      "--state-dir",
      first.stateDir,
    ]);
    daemons.push(restarted);
    expect(await startRecord(restarted)).toMatchObject({
      socketPath: first.socketPath,
      stateDir: first.stateDir,
    });
    const { data: restored } = await command(first, [
      "logs",
      invocation.invocationId,
      "--json",
    ]);
    expect(restored.records).toEqual(all.records);
  } finally {
    for (const daemon of daemons) daemon.kill();
    await Promise.all(daemons.map((daemon) => daemon.exited));
    await rm(directory, { recursive: true, force: true });
  }
}, 40_000);
