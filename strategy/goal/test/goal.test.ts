import { describe, expect, test } from "bun:test";
import {
  GOAL_PROTOCOL_END,
  GOAL_PROTOCOL_MARKER,
  buildGoalPrompt,
  goalAgent,
  goalStrategy,
  parseGoalReply,
} from "../src/index";

const baseInput = {
  agent: {
    id: "worker",
    prompt: "Work carefully.",
    cwd: "/tmp/work",
  },
  goal: "Ship the feature",
};

function compile(extra: Record<string, unknown> = {}) {
  return goalStrategy.compile({ ...baseInput, ...extra });
}

function buildAgent(extra: Record<string, unknown> = {}) {
  return compile(extra).waves[0]!.agents[0]!;
}

function statusBlock(
  status: string,
  extra: Record<string, unknown> = {},
): string {
  return `${GOAL_PROTOCOL_MARKER}\n${JSON.stringify({ status, ...extra })}\n${GOAL_PROTOCOL_END}`;
}

function context(
  text: unknown,
  overrides: Record<string, unknown> = {},
  agent = buildAgent(),
) {
  return {
    agent,
    result: { status: "succeeded", text },
    turns: 1,
    elapsedMs: 0,
    ...overrides,
  } as any;
}

describe("goalAgent", () => {
  test("builds the same normalized agent as the standalone strategy", () => {
    const input = {
      ...baseInput,
      maxTurns: 3,
      timeoutMs: 5000,
      verifier: { name: "tests", evidence: { command: "bun test" } },
      agent: {
        ...baseInput.agent,
        profile: "local",
        preset: "reviewer",
        model: "provider/model",
        settings: { mode: "read-only" },
      },
    };

    const spec = goalAgent(input);
    expect(spec).toEqual(goalStrategy.compile(input).waves[0]!.agents[0]);
    expect(spec.preset).toBe("reviewer");
    expect(spec.strategy).toBe("goal");
    expect(spec.strategyInput).toEqual({
      goal: "Ship the feature",
      maxTurns: 3,
      timeoutMs: 5000,
      verifier: { name: "tests", evidence: { command: "bun test" } },
    });
    expect(spec.prompt.trimEnd().endsWith(GOAL_PROTOCOL_END)).toBe(true);
  });

  test("rejects invalid input with the same normalization errors", () => {
    expect(() => goalAgent(null as never)).toThrow(
      /goal strategy input: must be a plain object/,
    );
    expect(() => goalAgent({ ...baseInput, goal: "   " } as never)).toThrow(
      /goal: must not be empty/,
    );
    expect(() => goalAgent({ ...baseInput, extra: true } as never)).toThrow(
      /extra/,
    );
  });

  test("returns a fresh serializable agent", () => {
    const input = {
      ...baseInput,
      verifier: { name: "tests", evidence: { command: "bun test" } },
      agent: { ...baseInput.agent, settings: { nested: { value: 1 } } },
    };
    const spec = goalAgent(input);
    (spec.settings as { nested: { value: number } }).nested.value = 2;
    expect(input.agent.settings.nested.value).toBe(1);
    expect(() => JSON.stringify(spec)).not.toThrow();
  });
});

describe("goalStrategy.compile", () => {
  test("declares the goal strategy and single adapter", () => {
    expect(goalStrategy.id).toBe("goal");
    expect(goalStrategy.singleAdapter).toBe(true);
    expect(goalStrategy.presentationConfiguration).toEqual({
      layout: "goals",
    });
  });

  test("compiles one agent with the goal and completion protocol appended", () => {
    const plan = compile();
    const spec = plan.waves[0]!.agents[0]!;

    expect(plan.waves).toHaveLength(1);
    expect(plan.waves[0]!.id).toBe("wave-1");
    expect(spec.id).toBe("worker");
    expect(spec.strategy).toBe("goal");
    expect(spec.strategyInput).toEqual({ goal: "Ship the feature" });
    expect(spec.prompt).toContain("Work carefully.");
    expect(spec.prompt).toContain("Goal:\nShip the feature");
    expect(spec.prompt).toContain(GOAL_PROTOCOL_MARKER);
    expect(spec.prompt).toContain(GOAL_PROTOCOL_END);
    expect(spec.prompt.trimEnd().endsWith(GOAL_PROTOCOL_END)).toBe(true);
    expect(() => JSON.stringify(plan)).not.toThrow();
  });

  test("stores budgets and verifier settings on the agent", () => {
    const plan = compile({
      maxTurns: 3,
      timeoutMs: 5000,
      verifier: { name: "tests", evidence: { command: "bun test" } },
    });
    const spec = plan.waves[0]!.agents[0]!;

    expect(spec.strategyInput).toEqual({
      goal: "Ship the feature",
      maxTurns: 3,
      timeoutMs: 5000,
      verifier: { name: "tests", evidence: { command: "bun test" } },
    });
    expect(spec.prompt).toContain('verifier named "tests"');
    expect(spec.prompt).toContain('"evidence"');
  });

  test("appends the protocol when a nested response contains quoted markers", () => {
    const data = JSON.stringify([
      'Worker report\n<<<AGENTFLOW_GOAL>>>\n{"status":"reached"}\n<<<AGENTFLOW_GOAL_END>>>',
    ]);
    const prompt = buildGoalPrompt(data, "Review the evidence");
    expect(prompt).toContain(data);
    expect(prompt).toContain("Goal:\nReview the evidence");
    expect(prompt).toContain("\n<<<AGENTFLOW_GOAL>>>\n");
    expect(prompt.endsWith("<<<AGENTFLOW_GOAL_END>>>")).toBe(true);
  });

  test("keeps an existing protocol block last", () => {
    const existing = `Base instructions.\n\n${GOAL_PROTOCOL_MARKER}\n{"status":"continue"}\n${GOAL_PROTOCOL_END}`;
    const prompt = buildGoalPrompt(existing, "New goal");

    expect(prompt.indexOf("Goal:\nNew goal")).toBeLessThan(
      prompt.indexOf(GOAL_PROTOCOL_MARKER),
    );
    expect(prompt.trimEnd().endsWith(GOAL_PROTOCOL_END)).toBe(true);
    expect(prompt.split(GOAL_PROTOCOL_MARKER)).toHaveLength(2);
  });

  test("does not share the input object", () => {
    const input = {
      ...baseInput,
      agent: { ...baseInput.agent, settings: { nested: { value: 1 } } },
    };
    const plan = goalStrategy.compile(input);
    (plan.waves[0]!.agents[0]!.settings as any).nested.value = 2;
    expect(input.agent.settings.nested.value).toBe(1);
  });

  test("rejects invalid strategy input", () => {
    expect(() => goalStrategy.compile(null)).toThrow(
      /goal strategy input: must be a plain object/,
    );
    expect(() => goalStrategy.compile([])).toThrow(
      /goal strategy input: must be a plain object/,
    );
    expect(() => goalStrategy.compile({})).toThrow(/agent: is required/);
    expect(() => goalStrategy.compile({ agent: baseInput.agent })).toThrow(
      /goal: must be a string/,
    );
    expect(() => goalStrategy.compile({ ...baseInput, goal: "   " })).toThrow(
      /goal: must not be empty/,
    );
    expect(() => goalStrategy.compile({ ...baseInput, extra: true })).toThrow(
      /extra/,
    );
    expect(() => goalStrategy.compile({ ...baseInput, agent: null })).toThrow(
      /agent: must be a plain object/,
    );
    expect(() =>
      goalStrategy.compile({
        ...baseInput,
        agent: { ...baseInput.agent, id: "bad id" },
      }),
    ).toThrow(/agent.id/);
  });

  test("rejects invalid budgets", () => {
    expect(() => goalStrategy.compile({ ...baseInput, maxTurns: 0 })).toThrow(
      /maxTurns/,
    );
    expect(() => goalStrategy.compile({ ...baseInput, maxTurns: 1.5 })).toThrow(
      /maxTurns/,
    );
    expect(() => goalStrategy.compile({ ...baseInput, maxTurns: "2" })).toThrow(
      /maxTurns/,
    );
    expect(() => goalStrategy.compile({ ...baseInput, timeoutMs: -1 })).toThrow(
      /timeoutMs/,
    );
    expect(() =>
      goalStrategy.compile({ ...baseInput, timeoutMs: 1.5 }),
    ).toThrow(/timeoutMs/);
    expect(() =>
      goalStrategy.compile({ ...baseInput, timeoutMs: "10" }),
    ).toThrow(/timeoutMs/);
  });

  test("rejects invalid verifier settings", () => {
    expect(() => goalStrategy.compile({ ...baseInput, verifier: "" })).toThrow(
      /verifier/,
    );
    expect(() => goalStrategy.compile({ ...baseInput, verifier: {} })).toThrow(
      /name/,
    );
    expect(() =>
      goalStrategy.compile({ ...baseInput, verifier: { name: "" } }),
    ).toThrow(/name/);
    expect(() =>
      goalStrategy.compile({ ...baseInput, verifier: { name: "x", extra: 1 } }),
    ).toThrow(/extra/);
    expect(() =>
      goalStrategy.compile({
        ...baseInput,
        verifier: { name: "x", evidence: () => true },
      }),
    ).toThrow(/JSON-serializable/);
  });
});

describe("goalStrategy.decide", () => {
  test("completes on a reached reply without a verifier", async () => {
    const decision = await goalStrategy.decide(
      context(
        `All done.\n\n${statusBlock("reached", { reason: "implemented" })}`,
      ),
    );

    expect(decision).toEqual({ status: "complete", reason: "implemented" });
    expect("sessionId" in decision).toBe(false);
  });

  test("passes reply evidence to a configured string verifier", async () => {
    const calls: unknown[][] = [];
    const decision = await goalStrategy.decide(
      context(
        statusBlock("reached", {
          reason: "implemented",
          evidence: { file: "a.ts" },
        }),
        {
          verify: async (name: string, evidence: unknown) => {
            calls.push([name, evidence]);
            return true;
          },
        },
        buildAgent({ verifier: "check" }),
      ),
    );

    expect(decision).toEqual({ status: "complete", reason: "implemented" });
    expect(calls).toEqual([["check", { file: "a.ts" }]]);
  });

  test("uses fixed verifier evidence when configured", async () => {
    let received: unknown;
    const decision = await goalStrategy.decide(
      context(
        statusBlock("reached", {
          reason: "implemented",
          evidence: { ignored: true },
        }),
        {
          verify: async (_name: string, evidence: unknown) => {
            received = evidence;
            return true;
          },
        },
        buildAgent({ verifier: { name: "check", evidence: { fixed: true } } }),
      ),
    );

    expect(decision).toEqual({ status: "complete", reason: "implemented" });
    expect(received).toEqual({ fixed: true });
  });

  test("continues when verification fails", async () => {
    const decision = await goalStrategy.decide(
      context(
        statusBlock("reached", {
          reason: "implemented",
          evidence: { file: "a.ts" },
        }),
        { verify: async () => false },
        buildAgent({ verifier: "check" }),
      ),
    );

    expect(decision.status).toBe("continue");
    expect(decision.reason).toContain("verification failed");
    expect(decision.prompt).toContain("rejected the evidence");
    expect(decision.prompt).toContain(GOAL_PROTOCOL_MARKER);
    expect(decision.prompt).toContain(GOAL_PROTOCOL_END);
  });

  test("pauses when verification fails and the turn budget is exhausted", async () => {
    const decision = await goalStrategy.decide(
      context(
        statusBlock("reached", { reason: "implemented" }),
        { turns: 1, verify: async () => false },
        buildAgent({ verifier: "check", maxTurns: 1 }),
      ),
    );

    expect(decision.status).toBe("paused");
    expect(decision.reason).toContain('verifier "check" rejected');
    expect(decision.reason).toContain("turn budget");
  });

  test("pauses when verification fails and the time budget is exhausted", async () => {
    const decision = await goalStrategy.decide(
      context(
        statusBlock("reached", { reason: "implemented" }),
        { elapsedMs: 50, verify: async () => false },
        buildAgent({ verifier: "check", timeoutMs: 50 }),
      ),
    );

    expect(decision.status).toBe("paused");
    expect(decision.reason).toContain("time budget");
  });

  test("pauses when a verifier is configured but unavailable", async () => {
    const decision = await goalStrategy.decide(
      context(statusBlock("reached"), {}, buildAgent({ verifier: "check" })),
    );

    expect(decision.status).toBe("paused");
    expect(decision.reason).toContain("no verifier");
  });

  test("pauses when the verifier throws or returns a non-boolean", async () => {
    const thrown = await goalStrategy.decide(
      context(
        statusBlock("reached"),
        {
          verify: () => {
            throw new Error("boom");
          },
        },
        buildAgent({ verifier: "check" }),
      ),
    );
    expect(thrown.status).toBe("paused");
    expect(thrown.reason).toContain("boom");

    const nonBoolean = await goalStrategy.decide(
      context(
        statusBlock("reached"),
        { verify: async () => "yes" },
        buildAgent({ verifier: "check" }),
      ),
    );
    expect(nonBoolean.status).toBe("paused");
    expect(nonBoolean.reason).toContain("did not return a boolean");
  });

  test("handles reached on the last explicitly allowed turn", async () => {
    const decision = await goalStrategy.decide(
      context(
        statusBlock("reached", { reason: "done" }),
        { turns: 1 },
        buildAgent({ maxTurns: 1 }),
      ),
    );

    expect(decision).toEqual({ status: "complete", reason: "done" });
  });

  test("handles reached after the time budget elapsed", async () => {
    const decision = await goalStrategy.decide(
      context(
        statusBlock("reached", { reason: "done" }),
        { elapsedMs: 1000 },
        buildAgent({ timeoutMs: 1 }),
      ),
    );

    expect(decision).toEqual({ status: "complete", reason: "done" });
  });

  test("continues without a default turn or time budget", async () => {
    const decision = await goalStrategy.decide(
      context(
        statusBlock("continue", { reason: "more work" }),
        { turns: 1000, elapsedMs: 10_000_000 },
        buildAgent(),
      ),
    );

    expect(decision.status).toBe("continue");
    expect(decision.reason).toBe("more work");
    expect(decision.prompt).toContain("Continue working toward the goal.");
    expect(decision.prompt).not.toContain("more work");
    expect(decision.prompt).toContain(GOAL_PROTOCOL_MARKER);
    expect("sessionId" in decision).toBe(false);
  });

  test("pauses a continue when the turn budget is exhausted", async () => {
    const stillAllowed = await goalStrategy.decide(
      context(
        statusBlock("continue"),
        { turns: 1 },
        buildAgent({ maxTurns: 2 }),
      ),
    );
    expect(stillAllowed.status).toBe("continue");

    const paused = await goalStrategy.decide(
      context(
        statusBlock("continue"),
        { turns: 2 },
        buildAgent({ maxTurns: 2 }),
      ),
    );
    expect(paused.status).toBe("paused");
    expect(paused.reason).toContain("turn budget of 2");
  });

  test("pauses a continue when the time budget is exhausted", async () => {
    const stillAllowed = await goalStrategy.decide(
      context(
        statusBlock("continue"),
        { elapsedMs: 99 },
        buildAgent({ timeoutMs: 100 }),
      ),
    );
    expect(stillAllowed.status).toBe("continue");

    const paused = await goalStrategy.decide(
      context(
        statusBlock("continue"),
        { elapsedMs: 100 },
        buildAgent({ timeoutMs: 100 }),
      ),
    );
    expect(paused.status).toBe("paused");
    expect(paused.reason).toContain("time budget of 100ms");
  });

  test("pauses a blocked reply with the blocker reason", async () => {
    const decision = await goalStrategy.decide(
      context(statusBlock("blocked", { reason: "needs credentials" })),
    );

    expect(decision.status).toBe("paused");
    expect(decision.reason).toBe("blocked: needs credentials");
    expect("sessionId" in decision).toBe(false);
  });

  test("pauses on malformed or untrusted replies", async () => {
    const replies: unknown[] = [
      undefined,
      null,
      "",
      "plain prose without a status block",
      statusBlock("done"),
      statusBlock("Continue"),
      statusBlock("reached", { reason: 1 }),
      statusBlock("blocked"),
      statusBlock("blocked", { reason: "   " }),
      `${GOAL_PROTOCOL_MARKER}\nnot json\n${GOAL_PROTOCOL_END}`,
      `${statusBlock("continue")}\n\n${statusBlock("reached")}`,
      `${statusBlock("continue")}\ntrailing text`,
      `${GOAL_PROTOCOL_END}\n${GOAL_PROTOCOL_MARKER}\n{"status":"continue"}`,
    ];

    for (const reply of replies) {
      const decision = await goalStrategy.decide(context(reply));
      expect(decision.status).toBe("paused");
      expect(decision.reason).toContain("invalid goal response");
    }
  });

  test("accepts prose before the block and an optional json code fence", async () => {
    const fenced = `Prose first.\n\n${GOAL_PROTOCOL_MARKER}\n\`\`\`json\n${JSON.stringify(
      {
        status: "continue",
        reason: "more",
        extra: "ignored",
      },
    )}\n\`\`\`\n${GOAL_PROTOCOL_END}`;
    const decision = await goalStrategy.decide(context(fenced));

    expect(decision.status).toBe("continue");
    expect(decision.reason).toBe("more");

    const inline = `Inline. ${GOAL_PROTOCOL_MARKER}{"status":"reached","reason":"inline"}${GOAL_PROTOCOL_END}`;
    const inlineDecision = await goalStrategy.decide(context(inline));
    expect(inlineDecision).toEqual({ status: "complete", reason: "inline" });
  });

  test("accepts bare status words and JSON status replies", async () => {
    const word = await goalStrategy.decide(context("reached"));
    expect(word).toEqual({ status: "complete" });

    const json = await goalStrategy.decide(
      context('{"status":"continue","reason":"more"}'),
    );
    expect(json.status).toBe("continue");
    expect(json.reason).toBe("more");

    const fenced = await goalStrategy.decide(
      context('```json\n{"status":"reached","reason":"done"}\n```'),
    );
    expect(fenced).toEqual({ status: "complete", reason: "done" });

    const blocked = await goalStrategy.decide(context("blocked"));
    expect(blocked.status).toBe("paused");
    expect(blocked.reason).toContain("blocked");
  });

  test("pauses on failed or interrupted native turns", async () => {
    const failed = await goalStrategy.decide(
      context(undefined, {
        result: { status: "failed", error: "provider failed" },
      }),
    );
    expect(failed).toEqual({ status: "failed", reason: "provider failed" });

    const interrupted = await goalStrategy.decide(
      context(undefined, { result: { status: "interrupted" } }),
    );
    expect(interrupted.status).toBe("paused");
    expect(interrupted.reason).toContain("interrupted");
  });

  test("pauses when goal settings are missing from the agent", async () => {
    const incompleteAgent = { ...buildAgent() };
    delete (incompleteAgent as any).strategyInput;

    const decision = await goalStrategy.decide(
      context(statusBlock("continue"), {}, incompleteAgent as any),
    );
    expect(decision.status).toBe("paused");
    expect(decision.reason).toContain("invalid goal settings");
  });

  test("pauses on an invalid turn context", async () => {
    const nullContext = await goalStrategy.decide(null as any);
    expect(nullContext.status).toBe("paused");
    expect(nullContext.reason).toContain("turn context");

    for (const overrides of [
      { turns: -1 },
      { turns: 1.5 },
      { elapsedMs: -1 },
      { elapsedMs: Number.NaN },
    ]) {
      const decision = await goalStrategy.decide(
        context(statusBlock("continue"), overrides),
      );
      expect(decision.status).toBe("paused");
    }
  });
});

describe("parseGoalReply", () => {
  test("parses a tagged JSON reply", () => {
    expect(
      parseGoalReply(
        statusBlock("reached", { reason: "ok", evidence: { value: 1 } }),
      ),
    ).toEqual({
      status: "reached",
      reason: "ok",
      evidence: { value: 1 },
    });
  });

  test("rejects replies without exactly one status block", () => {
    expect(() => parseGoalReply("nothing")).toThrow(/recognized/);
    expect(() =>
      parseGoalReply(`${statusBlock("continue")}\n${statusBlock("reached")}`),
    ).toThrow(/exactly one/);
  });

  test("parses exact status words and JSON status objects", () => {
    expect(parseGoalReply("continue")).toEqual({ status: "continue" });
    expect(parseGoalReply("reached")).toEqual({ status: "reached" });
    expect(parseGoalReply("blocked")).toEqual({
      status: "blocked",
      reason: "goal reported a blocker without details",
    });
    expect(parseGoalReply('{"status":"reached","reason":"ok"}')).toEqual({
      status: "reached",
      reason: "ok",
    });
  });
});
