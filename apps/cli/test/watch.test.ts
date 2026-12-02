import { describe, expect, test } from "bun:test";
import { watchRun } from "../src/watch";
import { TimeoutError } from "../src/errors";
import type { AgentFlowEvent, ClientLike, Writer } from "../src/types";

function collector(): Writer & { text: string } {
  return {
    text: "",
    write(chunk: string | Uint8Array) {
      this.text +=
        typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    },
  };
}

const event = (seq: number, type = "turn"): AgentFlowEvent => ({
  seq,
  runId: "run-1",
  type,
  at: seq,
});

function client(
  batches: AgentFlowEvent[][],
  statuses: string[] = ["running"],
): ClientLike {
  return {
    start: async () => ({}),
    runs: async () => [],
    status: async () => ({
      id: "run-1",
      status: statuses.length > 1 ? statuses.shift() : statuses[0],
      waves: [],
    }),
    events: async () => batches.shift() ?? [],
    append: async () => ({}),
    send: async () => ({}),
    seal: async () => ({}),
    cancel: async () => ({}),
    resume: async () => ({}),
    limits: async () => ({ groups: [] }),
    output: async () => ({ type: "text", value: "" }),
    close: async () => undefined,
  };
}

describe("event watch", () => {
  test("emits ordered NDJSON and advances the cursor", async () => {
    const stdout = collector();
    const result = await watchRun({
      client: client([[event(2, "b"), event(1, "a")]]),
      runId: "run-1",
      write: stdout,
      once: true,
    });
    expect(result).toEqual({ events: 2, cursor: 2, terminal: false });
    const lines = stdout.text.trim().split("\n");
    expect(JSON.parse(lines[0] as string).seq).toBe(1);
    expect(JSON.parse(lines[1] as string).seq).toBe(2);
  });

  test("follows until terminal and reads trailing events once", async () => {
    const stdout = collector();
    const result = await watchRun({
      client: client([[event(1)], [event(2)]], ["running", "completed"]),
      runId: "run-1",
      write: stdout,
      sleep: async () => undefined,
    });
    expect(result.terminal).toBe(true);
    expect(result.cursor).toBe(2);
    expect(stdout.text.trim().split("\n")).toHaveLength(2);
  });

  test("times out while a run stays running", async () => {
    let clock = 0;
    await expect(
      watchRun({
        client: client([[]], ["running"]),
        runId: "run-1",
        write: collector(),
        sleep: async () => undefined,
        timeoutMs: 10,
        now: () => {
          const value = clock;
          clock += 100;
          return value;
        },
      }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });
});
