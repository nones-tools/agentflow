import { expect, test } from "bun:test";
import { createCodexAdapter } from "../src/index";
import type { SpawnLike } from "../src/types";

const thread = "0d891cb2-4c52-4725-8bee-9545d9bb5ee0";
const profile = {
  id: "planner",
  adapter: "codex",
  model: "configured",
  settings: { sandbox: "read-only" },
};
const agent = {
  id: "worker",
  cwd: process.cwd(),
  model: "requested",
  prompt: "synthetic",
};

function fixture(events: object[], code = 0) {
  const commands: string[][] = [];
  const prompts: string[] = [];
  const spawn: SpawnLike = (command) => {
    commands.push(command);
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    const output = new TransformStream<Uint8Array>();
    const writer = output.writable.getWriter();
    return {
      pid: 1,
      exited,
      stdout: output.readable,
      stderr: null,
      kill() {
        resolveExit(143);
        void writer.close().catch(() => undefined);
      },
      stdin: new WritableStream({
        write(bytes) {
          prompts.push(new TextDecoder().decode(bytes));
        },
        async close() {
          for (const event of events)
            await writer.write(
              new TextEncoder().encode(JSON.stringify(event) + "\n"),
            );
          await writer.close();
          resolveExit(code);
        },
      }),
    };
  };
  return { spawn, commands, prompts };
}

test("forwards the explicit model, records the native thread and resumes it", async () => {
  const mock = fixture([
    { type: "thread.started", thread_id: thread },
    { type: "item.completed", item: { type: "agent_message", text: "done" } },
    { type: "turn.completed" },
  ]);
  const adapter = createCodexAdapter({ spawn: mock.spawn });
  const sessionId = await adapter.open(agent, profile, {
    instructions: "additional context",
  });
  const receipts: string[] = [];
  const first = await adapter.turn({
    agent,
    profile,
    sessionId,
    turnId: "turn_1",
    prompt: agent.prompt,
    onReceipt: (_, id) => receipts.push(id!),
  });
  expect(first).toEqual({ status: "succeeded", text: "done" });
  expect(receipts).toEqual([thread]);
  expect(mock.commands[0]).toContain("requested");
  expect(mock.commands[0]).not.toContain("configured");
  expect(mock.commands[0]).toContain("read-only");
  expect(mock.prompts[0]).toContain("additional context");
  await adapter.turn({
    agent: { ...agent, model: undefined },
    profile,
    sessionId: thread,
    turnId: "turn_2",
    prompt: "continue",
  });
  expect(mock.commands[1]).toContain("resume");
  expect(mock.commands[1]).toContain(thread);
  expect(mock.commands[1]).toContain("configured");
  expect(mock.prompts[1]).toBe("continue");
});

test("an aborted native attempt is never reported as a successful turn", async () => {
  const mock = fixture([{ type: "thread.started", thread_id: thread }], 1);
  const adapter = createCodexAdapter({ spawn: mock.spawn });
  const sessionId = await adapter.open(agent, profile);
  const result = await adapter.turn({
    agent,
    profile,
    sessionId,
    turnId: "interrupted",
    prompt: agent.prompt,
  });
  expect(result.status).toBe("interrupted");
  expect(mock.commands).toHaveLength(1);
});
