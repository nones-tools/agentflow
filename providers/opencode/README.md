# `@nones/agentflow-opencode`

Local OpenCode V2 HTTP provider adapter for AgentFlow. It connects to a loopback
OpenCode service, opens native sessions, submits turns and maps completion,
rate-limit and interruption signals into AgentFlow contracts.

The adapter has no runtime dependencies and keeps structural copies of the
shared contracts, so importing it never loads `@nones/agentflow-core` or its
server.

## Install

```sh
bun add @nones/agentflow-opencode
```

Bun 1.4.5 or newer is required.

## Direct use

```ts
import { createOpenCodeAdapter } from "@nones/agentflow-opencode";

const adapter = createOpenCodeAdapter({
  resolveCredential: (ref) => {
    // Trusted host code resolves the reference. The adapter never reads token
    // files, credential stores or environment variables on its own.
    if (ref === "env:OPENCODE_TOKEN") return process.env.OPENCODE_TOKEN;
    return undefined;
  },
});

const profile = {
  id: "local",
  adapter: "opencode",
  model: "provider/model",
  settings: {
    endpoint: "http://127.0.0.1:4096",
    auth: { type: "bearer", ref: "env:OPENCODE_TOKEN" },
  },
};

const agent = {
  id: "reviewer",
  prompt: "Review the current diff.",
  cwd: process.cwd(),
};

const sessionId = await adapter.open(agent, profile);

const result = await adapter.turn({
  sessionId,
  turnId: crypto.randomUUID(),
  agent,
  profile,
  prompt: agent.prompt,
  onReceipt: (id) => {
    // Persist the receipt so an ambiguous transport can be reconciled later.
    console.error(`receipt: ${id}`);
  },
});

console.log(result.status);
```

With `@nones/agentflow-core`, pass the adapter in `serve({ adapters })`. With
the CLI package, `agentflow serve` composes it automatically for profiles whose
`adapter` is `"opencode"`. See
[`examples/server.ts`](https://github.com/nones-tools/agentflow/blob/main/examples/server.ts).

## Profile settings

```ts
{
  endpoint: "http://127.0.0.1:4096", // or endpointName + resolveEndpoint
  auth: { type: "bearer", ref: "env:OPENCODE_TOKEN" },
  model: "provider/model",          // profile.model also works
  directory: "/path/to/worktree",    // or settings.cwd
  turnDelivery: "queue",             // or "steer"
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

`directory` / `cwd` is used for profile-level operations such as `doctor`, where
it is sent as the `location[directory]` query. `createOpenCodeAdapter` may also
receive an explicit `defaultCwd` fallback; the adapter never invents a cwd.

Endpoints must be loopback (`localhost`, `127.0.0.0/8` or `::1`) unless
`allowNonLoopback: true` is explicitly set on the adapter. Port discovery is not
automatic; a named endpoint must be registered deliberately through
`endpoints` or `resolveEndpoint`.

The adapter requests a concrete `provider/model` when creating a session and
polls `GET /api/session/{id}` until the native session exposes that model.

## Authentication references

Authentication is configured as a reference in local profile settings. The
adapter passes the reference to your `resolveCredential` callback and never
reads credentials itself. AgentFlow's CLI accepts only environment references;
trusted host code may resolve them from whatever local source it already owns.

Bearer:

```ts
auth: { type: "bearer", ref: "env:OPENCODE_TOKEN" }
```

Custom header:

```ts
auth: {
  type: "header",
  name: "Authorization",
  ref: "env:OPENCODE_AUTHORIZATION",
}
```

A bare string is treated as a bearer reference. The CLI resolves only explicit
`env:NAME`, `$NAME` or bare environment-variable references and never prints or
inventories the value. Credential files and provider auth stores are never read
by either package.

## Native endpoints used

- `POST /api/session`
- `GET /api/session/{sessionID}`
- `PUT /api/experimental/session/{sessionID}/instructions/entries/agentflow_modules`
  (only when session instructions are supplied)
- `POST /api/session/{sessionID}/prompt`
- `POST /api/experimental/session/{sessionID}/wait` (completion hint)
- `GET /api/session/{sessionID}/message`
- `GET /api/event` (SSE)
- `POST /api/session/{sessionID}/interrupt`
- `GET /api/model` (doctor only)

Both bare responses and `{ data: ... }` wrappers are accepted.

## Admission and observation semantics

- An explicit HTTP 429 before admission produces `status: "rate_limited"` with
  `safeToRetry: true`, the classified reason and `Retry-After` when present.
- A transport failure after prompt submission is ambiguous and maps to
  `status: "interrupted"`. The adapter never resubmits automatically.
- Receipts scope observation. Assistant messages are grouped only when they can
  be attributed to the current receipt or turn. Baseline message IDs and event
  timestamps prevent older terminal events from completing a new turn.
- A completed intermediate step whose finish reason is tool calls is not
  terminal. The turn continues until an explicit session idle/error or
  `session.execution.*` completion.
- A confirmed native `retry.scheduled` event with an HTTP 429 signal is emitted
  to `onEvent` as `{ type: "provider.rate_limit", data: { reason, retryAfterMs } }`.
  It is an observation only and never submits a duplicate turn.
- SSE and experimental-wait cancellation are awaited at turn close. Reader and
  observer tasks carry rejection handlers, so an open stream cannot surface an
  unhandled `AbortError`.
- `reconcile` requires a receipt and returns a result only for a terminal
  assistant message attributed to that receipt. Otherwise it returns
  `undefined` rather than guessing.
- `doctor` checks endpoint reachability and, when `/api/model` is available,
  whether the configured model is listed. HTTP 401/403 is reported with
  `ok: false`. An empty, unavailable or unknown catalogue is never treated as
  successful model verification.

## Tests

From a repository checkout:

```sh
bun test providers/opencode
```

Tests use an injected fetch and synthetic fixtures only. They do not contact a
server, read credentials, inspect environment variables or touch token files.
Auth coverage uses `resolveCredential`; the adapter has no literal-token or
environment-variable default.

## Documentation

- [Core contracts](https://github.com/nones-tools/agentflow/blob/main/docs/contracts.md)
- [Server bootstrap example](https://github.com/nones-tools/agentflow/blob/main/examples/server.ts)
- [CLI package](https://github.com/nones-tools/agentflow/tree/main/apps/cli)
- [Repository README](https://github.com/nones-tools/agentflow/blob/main/README.md)
- [Issues](https://github.com/nones-tools/agentflow/issues)

## License

MIT. See [LICENSE](https://github.com/nones-tools/agentflow/blob/main/LICENSE).
