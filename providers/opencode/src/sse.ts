/**
 * Minimal server-sent-events parser.
 *
 * It accepts split UTF-8 chunks, LF/CRLF/CR endings, comments, multi-line
 * `data:` fields, and the `event`, `id`, and `retry` fields. No external
 * dependency is used.
 */

export interface SseMessage {
  event?: string;
  data: string;
  id?: string;
  retry?: number;
}

export class SseParser {
  private buffer = "";
  private pendingCR = false;
  private event: string | undefined;
  private id: string | undefined;
  private retry: number | undefined;
  private data: string[] = [];

  push(chunk: string): SseMessage[] {
    let text = chunk;
    if (this.pendingCR) {
      if (text.startsWith("\n")) text = text.slice(1);
      this.pendingCR = false;
    }
    this.pendingCR = text.endsWith("\r");
    this.buffer += text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

    const messages: SseMessage[] = [];
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.consumeLine(line, messages);
      newline = this.buffer.indexOf("\n");
    }
    return messages;
  }

  flush(): SseMessage[] {
    const messages: SseMessage[] = [];
    if (this.buffer.length > 0) {
      const line = this.pendingCR ? this.buffer.slice(0, -1) : this.buffer;
      this.buffer = "";
      this.pendingCR = false;
      this.consumeLine(line, messages);
    }
    this.dispatch(messages);
    return messages;
  }

  private consumeLine(line: string, messages: SseMessage[]): void {
    if (line.length === 0) {
      this.dispatch(messages);
      return;
    }
    if (line.startsWith(":")) return;

    const colon = line.indexOf(":");
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : "";
    if (value.startsWith(" ")) value = value.slice(1);

    switch (field) {
      case "event":
        this.event = value;
        break;
      case "data":
        this.data.push(value);
        break;
      case "id":
        this.id = value;
        break;
      case "retry": {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) this.retry = parsed;
        break;
      }
      default:
        break;
    }
  }

  private dispatch(messages: SseMessage[]): void {
    if (this.data.length === 0 && this.event === undefined) {
      this.id = undefined;
      this.retry = undefined;
      return;
    }
    messages.push({
      event: this.event,
      data: this.data.join("\n"),
      id: this.id,
      retry: this.retry,
    });
    this.event = undefined;
    this.id = undefined;
    this.retry = undefined;
    this.data = [];
  }
}
