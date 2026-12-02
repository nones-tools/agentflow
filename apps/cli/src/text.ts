import type { BunFile } from "bun";

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

export async function readUtf8(file: BunFile): Promise<string> {
  return utf8.decode(await file.bytes());
}
