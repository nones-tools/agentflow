import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEngine,
  type ProviderAdapter,
  type Strategy,
} from "@nones/agentflow-core";

const localAdapter: ProviderAdapter = {
  id: "local-echo",
  async open(agent) {
    return `echo-${agent.id}`;
  },
  async turn({ prompt }) {
    return { status: "succeeded", text: prompt };
  },
  async send() {
    return {};
  },
  async cancel() {},
  async doctor() {
    return { ok: true };
  },
};

const singleWave: Strategy = {
  id: "single-wave",
  compile(input) {
    if (typeof input !== "string") throw new Error("Expected a prompt");
    return {
      waves: [
        {
          id: "first-wave",
          agents: [{ id: "echo", cwd: process.cwd(), prompt: input }],
        },
      ],
    };
  },
};

const stateDir = await mkdtemp(join(tmpdir(), "agentflow-core-example-"));
const engine = createEngine({
  stateDir,
  profiles: [{ id: "local", adapter: localAdapter.id, settings: {} }],
  defaultProfile: "local",
  adapters: [localAdapter],
  strategies: [singleWave],
});

try {
  await engine.ready();
  const { id } = await engine.start({
    strategy: singleWave.id,
    input: "Hello from core",
  });
  await engine.seal(id);

  const deadline = Date.now() + 5_000;
  for (;;) {
    const snapshot = engine.status(id);
    if (snapshot.status === "completed") {
      const reply = snapshot.agents[0]?.result?.text;
      if (reply === undefined) throw new Error(`Missing result for ${id}`);
      console.log(reply);
      break;
    }
    if (snapshot.status !== "running" && snapshot.status !== "idle") {
      throw new Error(`Run ${id}: ${snapshot.status}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${id}`);
    }
    await Bun.sleep(25);
  }
} finally {
  await engine.close();
  await rm(stateDir, { recursive: true, force: true });
}
