import { describe, expect, test } from "bun:test";
import { SseParser } from "../src/sse";

describe("SseParser", () => {
  test("parses split CRLF chunks and multi-line data", () => {
    const parser = new SseParser();
    const messages = [
      ...parser.push("event: session.execution.completed\r"),
      ...parser.push('\ndata: {"a":1,\r\n'),
      ...parser.push('data: "b":2}\r\n\r\n'),
    ];

    expect(messages).toEqual([
      {
        event: "session.execution.completed",
        data: '{"a":1,\n"b":2}',
        id: undefined,
        retry: undefined,
      },
    ]);
  });

  test("handles comments, ids, retry, and blank-line dispatch", () => {
    const parser = new SseParser();
    const messages = parser.push(
      ": heartbeat\nid: 7\nretry: 1500\ndata: hello\n\ndata: second\n\n",
    );

    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({
      event: undefined,
      data: "hello",
      id: "7",
      retry: 1500,
    });
    expect(messages[1].data).toBe("second");
  });

  test("flushes a trailing block without a final blank line", () => {
    const parser = new SseParser();
    expect(parser.push("event: session.idle\ndata: {}\n")).toEqual([]);
    expect(parser.flush()).toEqual([
      { event: "session.idle", data: "{}", id: undefined, retry: undefined },
    ]);
  });
});
