import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../src/client";
import { serve } from "../src/server";
import type { ServeHandle, ServeOptions } from "../src/types";

const tempRoots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "agentflow-server-"));
  tempRoots.push(root);
  return root;
}

function makePrivateDir(path: string): string {
  mkdirSync(path, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function optionsFor(stateDir: string): ServeOptions {
  return {
    stateDir,
    profiles: [],
    adapters: [],
    strategies: [],
  };
}

const encoder = new TextEncoder();

async function exchange(
  socketPath: string,
  chunks: Uint8Array[],
): Promise<unknown> {
  const decoder = new TextDecoder();
  const reply = Promise.withResolvers<string | null>();
  let buffer = "";
  let socket: Awaited<ReturnType<typeof Bun.connect>> | undefined;
  const timer = setTimeout(() => {
    reply.reject(new Error(`timed out waiting for a reply on ${socketPath}`));
  }, 2_000);
  try {
    socket = await Bun.connect({
      unix: socketPath,
      socket: {
        data(_socket, bytes) {
          buffer += decoder.decode(bytes, { stream: true });
          const newline = buffer.indexOf("\n");
          if (newline >= 0) reply.resolve(buffer.slice(0, newline));
        },
        connectError() {},
        close() {
          reply.resolve(null);
        },
      },
    });
    for (const [index, chunk] of chunks.entries()) {
      expect(socket.write(chunk)).toBe(chunk.byteLength);
      socket.flush();
      if (index < chunks.length - 1) await Bun.sleep(10);
    }
    const line = await reply.promise;
    return line === null ? null : JSON.parse(line);
  } finally {
    clearTimeout(timer);
    socket?.terminate();
  }
}

function ping(socketPath: string): Promise<unknown> {
  return exchange(socketPath, [encoder.encode('{"id":1,"action":"ping"}\n')]);
}

async function closeQuietly(handle: ServeHandle | undefined): Promise<void> {
  if (handle === undefined) return;
  await handle.close();
}

async function makeAbandonedSocket(socketPath: string): Promise<void> {
  await spawnAbandonedSocket(socketPath);
}

/** Leaves a SIGKILLed listener behind and reports the inode it bound. */
async function spawnAbandonedSocket(
  socketPath: string,
): Promise<{ ino: number }> {
  const script = `
    Bun.listen({ unix: ${JSON.stringify(socketPath)}, socket: { data() {} } });
  `;
  const child = Bun.spawn([process.execPath, "-e", script], {
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    const deadline = Date.now() + 5_000;
    while (!existsSync(socketPath)) {
      if (Date.now() > deadline) {
        throw new Error("child process did not create its socket");
      }
      await Bun.sleep(10);
    }
    return { ino: lstatSync(socketPath).ino };
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}

function writeReceipt(
  stateDir: string,
  socketPath: string,
  dev: number,
  ino: number,
): void {
  writeFileSync(
    join(stateDir, "socket.receipt"),
    `${JSON.stringify({ stateDir: realpathSync(stateDir), socketPath, dev, ino })}\n`,
    { mode: 0o600 },
  );
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("serve state directory safety", () => {
  test("preserves the mode of an existing private state directory", async () => {
    const root = makeRoot();
    const stateDir = makePrivateDir(join(root, "state"));
    const before = statSync(stateDir).mode & 0o7777;

    const handle = await serve(optionsFor(stateDir));
    try {
      expect(statSync(stateDir).mode & 0o7777).toBe(before);
      expect(before).toBe(0o700);
    } finally {
      await closeQuietly(handle);
    }
    expect(statSync(stateDir).mode & 0o7777).toBe(0o700);
  });

  test("creates a missing state directory with 0700 permissions", async () => {
    const root = makeRoot();
    const stateDir = join(root, "nested", "state");

    const handle = await serve(optionsFor(stateDir));
    try {
      expect(statSync(stateDir).mode & 0o7777).toBe(0o700);
      expect(statSync(join(root, "nested")).mode & 0o7777).toBe(0o700);
    } finally {
      await closeQuietly(handle);
    }
  });

  test("rejects a shared existing state directory without mutating it", async () => {
    const root = makeRoot();
    const stateDir = join(root, "shared");
    mkdirSync(stateDir);
    chmodSync(stateDir, 0o755);

    await expect(serve(optionsFor(stateDir))).rejects.toMatchObject({
      code: "conflict",
    });

    expect(statSync(stateDir).mode & 0o7777).toBe(0o755);
    expect(readdirSync(stateDir)).toEqual([]);
  });

  test("rejects a symlinked state directory without mutating the target", async () => {
    const root = makeRoot();
    const target = makePrivateDir(join(root, "target"));
    const link = join(root, "state-link");
    symlinkSync(target, link, "dir");

    await expect(serve(optionsFor(link))).rejects.toMatchObject({
      code: "conflict",
    });

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(statSync(target).mode & 0o7777).toBe(0o700);
    expect(readdirSync(target)).toEqual([]);
  });

  test("rejects a shared custom socket parent without touching it", async () => {
    const root = makeRoot();
    const stateDir = join(root, "state");
    const parent = join(root, "public");
    mkdirSync(parent);
    chmodSync(parent, 0o755);
    const socketPath = join(parent, "daemon.sock");

    await expect(
      serve({ ...optionsFor(stateDir), socketPath }),
    ).rejects.toMatchObject({ code: "conflict" });

    expect(statSync(parent).mode & 0o7777).toBe(0o755);
    expect(readdirSync(parent)).toEqual([]);
  });
});

describe("serve socket ownership", () => {
  test("two live default daemons cannot disrupt each other", async () => {
    const root = makeRoot();
    const first = await serve(optionsFor(join(root, "first")));
    let second: ServeHandle | undefined;
    try {
      second = await serve(optionsFor(join(root, "second")));
      expect(await ping(first.socketPath)).toMatchObject({ ok: true });
      expect(await ping(second.socketPath)).toMatchObject({ ok: true });

      await first.close();
      expect(existsSync(first.socketPath)).toBe(false);
      expect(existsSync(second.socketPath)).toBe(true);
      expect(await ping(second.socketPath)).toMatchObject({ ok: true });
    } finally {
      await closeQuietly(second);
      await closeQuietly(first);
    }
    expect(existsSync(second?.socketPath ?? "")).toBe(false);
  });

  test("an occupied custom socket is rejected and left untouched", async () => {
    const root = makeRoot();
    const parent = makePrivateDir(join(root, "capsule"));
    const socketPath = join(parent, "shared.sock");
    const first = await serve({
      ...optionsFor(join(root, "first")),
      socketPath,
    });
    const secondStateDir = join(root, "second");

    try {
      await expect(
        serve({ ...optionsFor(secondStateDir), socketPath }),
      ).rejects.toMatchObject({ code: "conflict" });

      expect(existsSync(socketPath)).toBe(true);
      expect(await ping(socketPath)).toMatchObject({ ok: true });
      expect(existsSync(join(secondStateDir, "daemon.lock"))).toBe(false);
    } finally {
      await closeQuietly(first);
    }
    expect(existsSync(socketPath)).toBe(false);
  });

  test("a live listener at the default path survives the stale-socket probe", async () => {
    const root = makeRoot();
    const defaultState = makePrivateDir(join(root, "default"));
    const socketPath = join(defaultState, "s.sock");
    const first = await serve({
      ...optionsFor(join(root, "other")),
      socketPath,
    });
    try {
      const { ino } = lstatSync(socketPath);
      await expect(serve(optionsFor(defaultState))).rejects.toMatchObject({
        code: "conflict",
      });
      expect(lstatSync(socketPath).ino).toBe(ino);
      expect(await ping(socketPath)).toMatchObject({ ok: true });
    } finally {
      await first.close();
    }
  });

  test("a live foreign lock is not deleted", async () => {
    const root = makeRoot();
    const stateDir = makePrivateDir(join(root, "state"));
    const lockPath = join(stateDir, "daemon.lock");
    const content = `${process.pid}\n`;
    writeFileSync(lockPath, content, { mode: 0o600 });

    await expect(serve(optionsFor(stateDir))).rejects.toMatchObject({
      code: "locked",
    });

    expect(readFileSync(lockPath, "utf8")).toBe(content);
  });

  test("a stale lock is reclaimed and a clean restart succeeds", async () => {
    const root = makeRoot();
    const stateDir = makePrivateDir(join(root, "state"));
    const lockPath = join(stateDir, "daemon.lock");
    // A PID above any practical kernel limit is guaranteed not to be alive.
    writeFileSync(lockPath, "2147483646\n", { mode: 0o600 });

    const handle = await serve(optionsFor(stateDir));
    try {
      expect(await ping(handle.socketPath)).toMatchObject({ ok: true });
    } finally {
      await closeQuietly(handle);
    }
    expect(existsSync(lockPath)).toBe(false);
  });

  test("closing does not delete a lock replaced by another owner", async () => {
    const root = makeRoot();
    const stateDir = makePrivateDir(join(root, "state"));
    const handle = await serve(optionsFor(stateDir));
    const lockPath = join(stateDir, "daemon.lock");
    const replacement = `${process.pid}\nreplacement-owner\n`;
    unlinkSync(lockPath);
    writeFileSync(lockPath, replacement, { mode: 0o600 });

    await handle.close();

    expect(readFileSync(lockPath, "utf8")).toBe(replacement);
  });

  test("a stale default socket is reclaimed and removed on close", async () => {
    const root = makeRoot();
    const stateDir = makePrivateDir(join(root, "state"));
    const socketPath = join(stateDir, "s.sock");

    await makeAbandonedSocket(socketPath);
    expect(lstatSync(socketPath).isSocket()).toBe(true);

    const handle = await serve(optionsFor(stateDir));
    try {
      expect(await ping(handle.socketPath)).toMatchObject({ ok: true });
    } finally {
      await closeQuietly(handle);
    }
    expect(existsSync(socketPath)).toBe(false);
  });

  test("a stale custom socket with a matching receipt is reclaimed", async () => {
    const root = makeRoot();
    const stateDir = makePrivateDir(join(root, "state"));
    const parent = makePrivateDir(join(root, "capsule"));
    const socketPath = join(parent, "custom.sock");

    const abandoned = await spawnAbandonedSocket(socketPath);
    const abandonedStats = lstatSync(socketPath);
    writeReceipt(stateDir, socketPath, abandonedStats.dev, abandoned.ino);

    const handle = await serve({ ...optionsFor(stateDir), socketPath });
    try {
      expect(await ping(handle.socketPath)).toMatchObject({ ok: true });
      // The new daemon published its own receipt for the socket it bound.
      const receipt = JSON.parse(
        readFileSync(join(stateDir, "socket.receipt"), "utf8"),
      );
      const bound = lstatSync(socketPath);
      expect(receipt).toMatchObject({
        stateDir: realpathSync(stateDir),
        socketPath,
        dev: bound.dev,
        ino: bound.ino,
      });
    } finally {
      await closeQuietly(handle);
    }
    expect(existsSync(socketPath)).toBe(false);
  });

  test("a SIGKILLed custom daemon restarts from its own receipt", async () => {
    const root = makeRoot();
    const stateDir = makePrivateDir(join(root, "state"));
    const parent = makePrivateDir(join(root, "capsule"));
    const socketPath = join(parent, "custom.sock");
    const script = `
      const { serve } = await import(${JSON.stringify(
        join(import.meta.dir, "..", "src", "server.ts"),
      )});
      await serve({
        stateDir: ${JSON.stringify(stateDir)},
        socketPath: ${JSON.stringify(socketPath)},
        profiles: [], adapters: [], strategies: [],
      });
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const receiptPath = join(stateDir, "socket.receipt");
      const deadline = Date.now() + 10_000;
      while (!existsSync(receiptPath)) {
        if (Date.now() > deadline) {
          throw new Error("child daemon did not publish its receipt");
        }
        await Bun.sleep(10);
      }
      expect(await ping(socketPath)).toMatchObject({ ok: true });
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    expect(lstatSync(socketPath).isSocket()).toBe(true);

    const handle = await serve({ ...optionsFor(stateDir), socketPath });
    try {
      expect(await ping(handle.socketPath)).toMatchObject({ ok: true });
    } finally {
      await closeQuietly(handle);
    }
    expect(existsSync(socketPath)).toBe(false);
  });

  test("a stale custom socket is not reclaimed for a different state dir", async () => {
    const root = makeRoot();
    const ownerState = makePrivateDir(join(root, "owner"));
    const otherState = makePrivateDir(join(root, "other"));
    const parent = makePrivateDir(join(root, "capsule"));
    const socketPath = join(parent, "custom.sock");

    const abandoned = await spawnAbandonedSocket(socketPath);
    const stats = lstatSync(socketPath);
    // Only the state dir differs from the recorded owner.
    writeReceipt(otherState, socketPath, stats.dev, abandoned.ino);

    try {
      await expect(
        serve({ ...optionsFor(ownerState), socketPath }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(lstatSync(socketPath).ino).toBe(abandoned.ino);
      expect(existsSync(join(ownerState, "socket.receipt"))).toBe(false);
    } finally {
      unlinkSync(socketPath);
    }
  });

  test("a stale custom socket with a wrong identity in the receipt is untouched", async () => {
    const root = makeRoot();
    const stateDir = makePrivateDir(join(root, "state"));
    const parent = makePrivateDir(join(root, "capsule"));
    const socketPath = join(parent, "custom.sock");

    const abandoned = await spawnAbandonedSocket(socketPath);
    const stats = lstatSync(socketPath);
    writeReceipt(stateDir, socketPath, stats.dev, abandoned.ino + 1);

    await expect(
      serve({ ...optionsFor(stateDir), socketPath }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(lstatSync(socketPath).ino).toBe(abandoned.ino);
  });

  test("a live custom socket with a matching receipt stays active", async () => {
    const root = makeRoot();
    const stateDir = makePrivateDir(join(root, "state"));
    const parent = makePrivateDir(join(root, "capsule"));
    const socketPath = join(parent, "custom.sock");

    const first = await serve({ ...optionsFor(stateDir), socketPath });
    try {
      const { ino } = lstatSync(socketPath);
      await expect(
        serve({ ...optionsFor(stateDir), socketPath }),
      ).rejects.toMatchObject({ code: "locked" });
      expect(lstatSync(socketPath).ino).toBe(ino);
      expect(await ping(socketPath)).toMatchObject({ ok: true });
    } finally {
      await closeQuietly(first);
    }
    expect(existsSync(socketPath)).toBe(false);
  });
});

describe("native Unix JSONL", () => {
  test("decodes a UTF-8 character split across reads", async () => {
    const server = await serve(optionsFor(join(makeRoot(), "state")));
    try {
      const begin = '{"id":8,"action":"status","args":{"id":"';
      const bytes = encoder.encode(`${begin}🦊"}}\n`);
      const split = encoder.encode(begin).byteLength + 1;

      expect(
        await exchange(server.socketPath, [
          bytes.subarray(0, split),
          bytes.subarray(split),
        ]),
      ).toMatchObject({
        id: 8,
        ok: false,
        error: { code: "not_found", message: "run 🦊 does not exist" },
      });
    } finally {
      await server.close();
    }
  });

  test("enforces the request byte cap even when a newline arrives in the same read", async () => {
    const server = await serve({
      ...optionsFor(join(makeRoot(), "state")),
      rpc: { maxRequestBytes: 96 },
    });
    try {
      const request = `${JSON.stringify({ id: 1, action: "status", args: { id: "я".repeat(32) } })}\n`;
      expect(request.length).toBeLessThan(96);
      const bytes = encoder.encode(request);
      expect(bytes.byteLength).toBeGreaterThan(96);

      expect(await exchange(server.socketPath, [bytes])).toBeNull();
      expect(await ping(server.socketPath)).toMatchObject({ ok: true });
    } finally {
      await server.close();
    }
  });

  test("closes an idle socket at the configured millisecond timeout", async () => {
    const server = await serve({
      ...optionsFor(join(makeRoot(), "state")),
      rpc: { idleTimeoutMs: 25 },
    });
    try {
      expect(await exchange(server.socketPath, [])).toBeNull();
      expect(await ping(server.socketPath)).toMatchObject({ ok: true });
    } finally {
      await server.close();
    }
  });

  test("drains large request and reply frames without losing concurrent calls", async () => {
    const server = await serve(optionsFor(join(makeRoot(), "state")));
    const client = createClient({
      socketPath: server.socketPath,
      timeoutMs: 2_000,
    });
    try {
      const id = "Ω".repeat(300_000);
      const [status, runs] = await Promise.allSettled([
        client.status(id),
        client.runs(),
      ]);
      expect(status).toMatchObject({
        status: "rejected",
        reason: { code: "not_found" },
      });
      expect(status.status === "rejected" && status.reason.message).toBe(
        `run ${id} does not exist`,
      );
      expect(runs).toEqual({ status: "fulfilled", value: [] });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
