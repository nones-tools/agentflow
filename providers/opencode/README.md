# `@nones/agentflow-opencode`

Local OpenCode V2 HTTP provider adapter for AgentFlow. It is deliberately
local-only and has no runtime dependencies.

## Usage

```ts
import { createOpenCodeAdapter } from "@nones/agentflow-opencode";

const adapter = createOpenCodeAdapter({
  resolveCredential: async (ref) => {
    // Trusted host code resolves a credential reference. The adapter never
    // reads token files or environment variables itself.
    return await myCredentialSource(ref);
  },
});

const sessionId = await adapter.open(agent, profile, {
  // Passed only by trusted opt-in module composition.
  instructions: "Session-only module instructions.",
  permissions: [{ action: "shell", resource: "bd *", effect: "deny" }],
});
const result = await adapter.turn({
  sessionId,
  turnId,
  agent,
  profile,
  prompt: "Do the work",
  onReceipt: (id) => saveReceipt(id),
});
```

## Profile settings

```ts
{
  endpoint: "http://127.0.0.1:4096", // or endpointName + resolveEndpoint
  auth: { type: "bearer", ref: "opencode-local" },
  model: "openai/gpt-4.1",          // profile.model also works
  directory: "/path/to/worktree",    // or settings.cwd
  turnDelivery: "queue",            // or "steer"
  timeouts: {
    requestMs: 15_000,
    sessionReadyMs: 5_000,
    turnMs: 120_000,
    waitMs: 10_000
  },
  eventStream: true,
  headers: { "x-extra": "value" }
}
```

`directory` / `cwd` is used for profile-level operations such as `doctor`,
where it is sent as the `location[directory]` query. `createOpenCodeAdapter`
may also receive an explicit `defaultCwd` fallback; the adapter never invents a
cwd.

Endpoints must be loopback (`localhost`, `127.0.0.0/8`, or `::1`) unless
`allowNonLoopback` is explicitly set on the adapter. Port discovery is not
automatic; a named endpoint must be registered deliberately.

The adapter requests a concrete `provider/model` when creating a session and
polls `GET /api/session/{id}` until the native session exposes that model.

## Native endpoints used

- `POST /api/session`
- `GET /api/session/{sessionID}`
- `PUT /api/experimental/session/{sessionID}/instructions/entries/agentflow_modules` (only when session instructions are supplied)
- `POST /api/session/{sessionID}/prompt`
- `POST /api/experimental/session/{sessionID}/wait` (completion hint)
- `GET /api/session/{sessionID}/message`
- `GET /api/event` (SSE)
- `POST /api/session/{sessionID}/interrupt`
- `GET /api/model` (doctor only)

Both bare responses and `{ data: ... }` wrappers are accepted.

## Admission and observation semantics

- An explicit HTTP 429 before admission produces `status: "rate_limited"` with
  `safeToRetry: true`, the classified reason, and `Retry-After` when present.
- A transport failure after a prompt submission is treated as ambiguous and
  maps to `status: "interrupted"`. The adapter never resubmits automatically.
- Receipts scope observation. Assistant messages are grouped only when they can
  be attributed to the current receipt or turn; baseline message ids and event
  timestamps prevent older terminal events from completing a new turn. A
  completed intermediate step whose finish reason is tool-calls/tool-use is not
  terminal; the turn continues until an explicit session idle/error or
  `session.execution.*` completion.
- A confirmed native `retry.scheduled` event with an HTTP 429 signal is emitted
  to `onEvent` as `{ type: "provider.rate_limit", data: { reason, retryAfterMs } }`.
  It is an observation only and never submits a duplicate turn.
- SSE and experimental-wait cancellation are awaited at turn close. Reader
  cancellation and observer tasks always carry rejection handlers, so an open
  stream cannot surface an unhandled `AbortError`.
- `reconcile` requires a receipt and returns a result only for a terminal
  assistant message attributed to that receipt. Otherwise it returns
  `undefined` rather than guessing.
- `doctor` checks endpoint reachability and, when `/api/model` is available,
  whether the configured model is listed. HTTP 401/403 is reported with
  `ok: false`. An empty catalogue, an unavailable catalogue, or an unknown
  catalogue shape is never treated as model verification.

## Tests

```sh
bun test providers/opencode
```

Tests use an injected fetch and synthetic fixtures only. They do not contact a
server, read credentials, inspect environment variables, or touch token files.
Auth coverage uses `resolveCredential`; the adapter has no literal-token or
environment-variable default.
