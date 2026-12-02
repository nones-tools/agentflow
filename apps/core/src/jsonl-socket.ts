import type { Socket } from "bun";

const encoder = new TextEncoder();

export class JsonLines {
  private readonly decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  private length = 0;
  private text = "";

  constructor(private readonly maxBytes = Infinity) {}

  receive(chunk: Uint8Array, onLine: (line: string) => void): boolean {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      this.length += end - offset;
      if (this.length > this.maxBytes) return false;
      this.text += this.decoder.decode(chunk.subarray(offset, end), {
        stream: newline === -1,
      });
      if (newline === -1) return true;

      const line = this.text;
      this.text = "";
      this.length = 0;
      if (line.trim() !== "") onLine(line);
      offset = newline + 1;
    }
    return true;
  }
}

export class JsonLineWriter<Data> {
  private queue: Uint8Array[] = [];
  private offset = 0;

  constructor(private readonly socket: Socket<Data>) {}

  send(value: unknown): boolean {
    this.queue.push(encoder.encode(`${JSON.stringify(value)}\n`));
    return this.drain();
  }

  drain(): boolean {
    let consumed = 0;
    let wroteBytes = false;
    for (const frame of this.queue) {
      const written = this.socket.write(
        frame,
        this.offset,
        frame.byteLength - this.offset,
      );
      if (written === -1) {
        this.queue = [];
        this.offset = 0;
        return false;
      }
      if (written > 0) wroteBytes = true;
      this.offset += written;
      if (this.offset < frame.byteLength) break;
      this.offset = 0;
      consumed += 1;
    }

    if (consumed > 0) this.queue.splice(0, consumed);
    if (wroteBytes) this.socket.flush();
    return true;
  }
}
