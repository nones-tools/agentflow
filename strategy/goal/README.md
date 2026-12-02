# Goal strategy

`goalStrategy.compile(input)` accepts:

```ts
{
  agent: AgentSpec;
  goal: string;
  maxTurns?: number;   // integer >= 1, no default
  timeoutMs?: number;  // integer >= 0, no default
  verifier?: string | { name: string; evidence?: unknown };
}
```

It returns a one-wave `RunPlan`. The compiled agent has:

- a prompt containing the original prompt, `Goal: <goal>`, and the completion protocol;
- `strategy: "goal"`;
- `strategyInput` containing the validated goal settings.

The settings on `strategyInput` are also how `decide` reads the goal because
`TurnContext` does not carry the run-level input. An embedded goal agent can be
built with the same settings directly:

```ts
agent({
  ...,
  strategy: "goal",
  strategyInput: { goal, maxTurns, timeoutMs, verifier },
});
```

## Completion protocol

Every reply must end with exactly one block:

```
<<<AGENTFLOW_GOAL>>>
{"status":"continue","reason":"short reason"}
<<<AGENTFLOW_GOAL_END>>>
```

`status` must be exactly `continue`, `reached`, or `blocked`. `reason` is
required for `blocked`. A `reached` reply may include `evidence` for a
configured verifier. Prose before the block is allowed; text after the end
marker, multiple blocks, unknown statuses, malformed JSON, and missing blocked
reasons are all rejected. Rejections produce a `paused` decision with an
`invalid goal response: ...` diagnostic.

For compatibility, a reply containing no protocol markers may instead be
exactly one status word (`continue`, `reached`, or `blocked`) or a JSON status
object (optionally in a single fenced block). A plain `blocked` word uses a
generic blocker reason because it has no detail. If a protocol marker appears,
only the canonical tagged form is accepted.

## Decisions

- `reached` becomes `complete`, after the configured verifier passes.
- A configured verifier must be provided as `TurnContext.verify`. If it is
  missing, throws, returns a non-boolean, or rejects the evidence, the goal does
  not complete. A rejection becomes a `continue` decision with feedback for the
  next turn, unless a budget is already exhausted.
- `continue` becomes a `continue` decision whose prompt includes the protocol
  again, unless a budget is exhausted.
- `blocked` becomes `paused`.
- No decision carries a session ID, so core keeps the same session for every
  continuation turn.

`TurnContext.turns` is treated as the 1-based number of the current goal turn.
An explicit `maxTurns` is checked after a `reached` reply has been handled, so a
successful final turn completes. A `continue` on the final turn pauses. With no
`maxTurns` or `timeoutMs`, continuation may run indefinitely. `timeoutMs` is
checked against `TurnContext.elapsedMs` in the same way.
