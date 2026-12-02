# `@nones/agentflow-strategy-goal`

A same-session goal loop for AgentFlow. The agent receives a goal and a
structured completion protocol; each reply continues the same native session
until the goal is reached, blocked or a configured budget is exhausted.

## Install

```sh
bun add @nones/agentflow-strategy-goal
```

Bun 1.4.5 or newer is required.

## Input

```ts
{
  agent: AgentSpec;
  goal: string;
  maxTurns?: number;   // integer >= 1, no default
  timeoutMs?: number;  // integer >= 0, no default
  verifier?: string | { name: string; evidence?: unknown };
}
```

## Compile and run

```ts
import { goalStrategy } from "@nones/agentflow-strategy-goal";

const plan = goalStrategy.compile({
  agent: {
    id: "fixer",
    prompt: "Work in small verified steps.",
    cwd: process.cwd(),
  },
  goal: "Make `bun test apps/cli` pass without changing unrelated files.",
  maxTurns: 6,
  verifier: "tests-pass",
});
```

Through the CLI, pass the goal and its agent to the `goal` strategy:

```ts
const run = await flow.start({
  strategy: "goal",
  input: {
    agent: {
      id: "fixer",
      prompt: "Work in small verified steps.",
      cwd: process.cwd(),
    },
    goal: "Make `bun test apps/cli` pass.",
    maxTurns: 6,
  },
});
```

When composing a server from the project directory, register both the strategy
and any verifier. This verifier checks the test exit code in the server:

```ts
import type { ServeOptions } from "@nones/agentflow-core";
import { goalStrategy } from "@nones/agentflow-strategy-goal";

const strategyOptions = {
  strategies: [goalStrategy],
  verifiers: {
    "tests-pass": async () => {
      const tests = Bun.spawn([process.execPath, "test", "apps/cli"], {
        stdout: "ignore",
        stderr: "ignore",
      });
      return (await tests.exited) === 0;
    },
  },
} satisfies Pick<ServeOptions, "strategies" | "verifiers">;
```

The compiled agent has a prompt containing the original prompt, `Goal: <goal>`
and the completion protocol, plus `strategy: "goal"` and the validated settings
in `strategyInput`. Continuation decisions never change the session ID, so every
turn stays in the same native session.

## Completion protocol

Every reply must end with exactly one block:

```text
<<<AGENTFLOW_GOAL>>>
{"status":"continue","reason":"short reason"}
<<<AGENTFLOW_GOAL_END>>>
```

`status` must be exactly `continue`, `reached` or `blocked`. `reason` is required
for `blocked`. A `reached` reply may include `evidence` for a configured
verifier. Prose before the block is allowed. Text after the end marker, multiple
blocks, unknown statuses, malformed JSON and missing blocked reasons are
rejected; a rejection pauses the agent with an `invalid goal response: ...`
diagnostic.

For compatibility, a reply containing no protocol markers may instead be exactly
one status word (`continue`, `reached` or `blocked`) or a JSON status object,
optionally in a single fenced block. Once a protocol marker appears, only the
canonical tagged form is accepted.

## Decisions

- `reached` becomes `complete` after the configured verifier passes. Without a
  verifier, it completes directly.
- A configured verifier must be present as `TurnContext.verify`. If it is
  missing, throws, returns a non-boolean or rejects the evidence, the goal does
  not complete. A rejection becomes a `continue` decision with feedback until a
  budget is exhausted.
- `continue` becomes a continuation prompt containing the protocol again unless
  a budget is exhausted.
- `blocked` becomes `paused`.
- Failed turns become `failed`.

`TurnContext.turns` is the 1-based current goal turn. An explicit `maxTurns` is
checked after a `reached` reply is handled, so a successful final turn
completes; a `continue` on the final turn pauses. `timeoutMs` is compared against
`TurnContext.elapsedMs` in the same way. Without `maxTurns` or `timeoutMs`,
continuation may run until the goal is reached or blocked.

The package also exports `parseGoalReply`, `GoalResponseError`, `buildGoalPrompt`,
`goalProtocolText`, `appendGoalProtocol` and the `GOAL_PROTOCOL_*` constants for
custom integrations.

## Documentation

- [Goal example](https://github.com/nones-tools/agentflow/blob/main/examples/goal.ts)
- [Core contracts](https://github.com/nones-tools/agentflow/blob/main/docs/contracts.md)
- [Repository README](https://github.com/nones-tools/agentflow/blob/main/README.md)
- [Issues](https://github.com/nones-tools/agentflow/issues)

## License

MIT. See [LICENSE](https://github.com/nones-tools/agentflow/blob/main/LICENSE).
