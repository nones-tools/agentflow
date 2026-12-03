# AgentFlow implementation interfaces

Core defines and exports the integration contracts from `@nones/agentflow-core`. Type-only imports avoid loading the server inside strategies and providers. The packages share a release version and each has explicit exports. Keep local relative TypeScript and JavaScript specifiers extensionless.

## Wire plan and provider

- `Profile = { id: string; adapter: string; settings: Record<string, unknown>; model?: string; quotaGroup?: string; maxConcurrent?: number; initialConcurrent?: number; startsPerSecond?: number }`.
- `AgentSpec = { id: string; prompt: string; cwd: string; profile?: string; model?: string; preset?: string; settings?: Record<string, unknown>; strategy?: string; strategyInput?: unknown }`.
- `WaveSpec = { id: string; agents: AgentSpec[]; hole?: boolean }`.
- `ArtifactDeclaration = { id: string; type: "json" | "text" | "file"; required?: boolean; schema?: Record<string, unknown> }`.
- `RunPlan = { waves: WaveSpec[]; profile?: string; artifacts?: ArtifactDeclaration[]; scripts?: PlanHandlerStep[]; gates?: PlanHandlerStep[]; sealed?: boolean }`.
- `RunRequest = { id?: string; strategy: string; input: unknown; profile?: string }`. The strategy compiles its input into a RunPlan. The core validates the plan and resolves profiles. For agent and goal strategies a single wave is sufficient.
- `ProviderAdapter` has `id`, `open(agent, profile, session?): Promise<string>`, `turn(request): Promise<TurnResult>`, optional `reconcile(request): Promise<TurnResult | undefined>`, `send(request): Promise<{receipt?: string}>`, `cancel(request): Promise<void>`, and `doctor(profile): Promise<unknown>`. `open` creates a known native session without submitting its prompt. The optional `session` (`{ instructions?: string; permissions?: {action,resource,effect}[] }`) is passed only when opt-in modules are configured; it is session-scoped, not global provider configuration.
- `TurnRequest = { sessionId: string; turnId: string; agent: AgentSpec; profile: Profile; prompt: string; signal?: AbortSignal; receipt?: string; onReceipt?: (id: string) => void; onEvent?: (event: { type: string; data?: unknown }) => void }`.
- `TurnResult = { status: "succeeded" | "failed" | "interrupted" | "rate_limited"; text?: string; error?: string; rateLimit?: { reason: "concurrency" | "rate" | "quota" | "unknown"; retryAfterMs?: number; safeToRetry: boolean }; artifacts?: Record<string, unknown> }`.
- `SendRequest = { sessionId: string; agent: AgentSpec; profile: Profile; prompt: string; delivery: "steer" | "queue"; messageId: string }`. `CancelRequest = { sessionId: string; agent: AgentSpec; profile: Profile }`.

## Strategies and core

- `Strategy = { id: string; singleAdapter?: boolean; compile(input: unknown): RunPlan; decide?(context: TurnContext): Promise<TurnDecision> | TurnDecision }`.
- `TurnContext = { agent: AgentSpec; result: TurnResult; turns: number; elapsedMs: number; verify?: (name: string, evidence: unknown) => Promise<boolean> }`.
- `TurnDecision = { status: "complete" | "continue" | "paused" | "failed"; prompt?: string; reason?: string; artifacts?: Record<string, unknown> }`. Goal continuation always retains session ID. Core runs decision from agent.strategy or run.strategy once per successful native turn. Other statuses handled by core.
- `createEngine({stateDir, profiles, defaultProfile, adapters, strategies, verifiers?, modules?})`, profiles, adapters and strategies are arrays. The optional `modules: AgentFlowModule[]` is a trusted opt-in list; omitted means no module instructions, permissions or reply interception. Engine methods: `start(request)`, `runs()`, `status(id)`, `events(id,{after?,agentId?})`, `append(id,{waves,scripts?,gates?})`, `send(id,agentId,{prompt,delivery?,fromRun?,messageId?})`, `seal(id)`, `cancel(id)`, `resume(id,agentId,{prompt?})`, `limits()`, `output(id,artifactId)`, and `close()`. Provide persisted status/event types or straightforward serializable types. Start returns a run snapshot including `id`. Events expose monotonic `seq`, `type`, `runId`, optional `waveId` and `agentId`, and `data`. Engine schedules internally on start/recovery or state change.
- Core runtime exports `serve(options)` and `createClient({socketPath})` from its package. Local JSON RPC carries an allowlisted action and JSON args; client mirrors engine methods. For callers use signalable local event polling via cursor, with reasonable wait. Short Unix socket paths, private parent, no TCP listener.
- Strategy packages export `agentStrategy`, `workflowStrategy`, `goalStrategy` and `shellStrategy`. `agent(spec)` returns a serializable `AgentSpec`. Workflow input is `RunPlan`. Goal input is `{ agent, goal, maxTurns?, timeoutMs?, verifier? }`. Use `goalAgent(input)` to build an `AgentSpec` with the goal protocol for an agent in a workflow wave. Agent strategy input can be `{ agent, artifacts? }`. Core does not import strategy packages.

`FlowFacade.start()`, `status()` and `runs()` expose the same nested agent and
wave snapshot types as core. `result` on an agent remains optional. Check the
run and agent statuses before reading results. `agentDefaults` and a selected
`preset` are resolved before an agent is stored. The daemon keeps the admitted
settings across recovery.

A script can pass an imported `Strategy` to `flow.start()`. The CLI sends its
ID and serializable input. The daemon binds the ID to the strategy registered
in its config. An application can use the same registry directly with
`createEngine({ adapters, strategies, ... })` from core.

- OpenCode exports `createOpenCodeAdapter(options?)`. Settings support a named local endpoint and authentication reference (read only by HTTP client, never inventory credentials). Port discovery/change requires deliberate profile configuration. Native JSON/SSE mapping is tested against recorded synthetic fixtures.
- `@nones/agentflow-beads` exposes `createBoard({ cwd, exec? })` and the optional `createBeadsModule({ cwd, write?, ... })`. Board commands resolve the separately installed package for the project. Agent module registration is explicit.
- JS/TS workflow files export default async `(flow) => { ... }`. CLI injects client facade with start/append/status/send/seal and waitWave/output helpers. Initial user examples and a server bootstrap script live under examples/.

## Workflow operations (0.2, in progress)

User-facing behavior for inspection, logs, named runs, configuration trust,
lifecycle and distribution is specified in
[docs/specs/workflow-operations](specs/workflow-operations/README.md). This
section records only the shared wire names those specs add, so
implementations agree with each other. Schema and shape details stay in the
specs until the commands are wired; this document only pins names.

- Status vocabulary. Every surface that reports step or agent state uses one
  vocabulary: `succeeded`, `failed`, `paused`, `blocked`, `skipped`,
  `cancelled` and `interrupted`. Counts are split into terminal total and a
  per-status breakdown, so a total never implies success on its own.
- Run selector. Mutating commands take a stable run ID. Read-only commands
  accept a run ID or a run display name. An ambiguous or cross-project name is
  a usage error that lists the colliding IDs; it never silently picks one.
  Names are mutable metadata; IDs and lineage are immutable.
- Additive RPC. Inspection, logs and lifecycle mutations are new allowlisted
  actions on the existing socket protocol. Existing engine methods, existing
  command output shapes and existing exit codes keep their meaning.
- Operation and receipt IDs. Attempts record the operation ID, native
  turn/message ID and any admission receipt. A missing receipt is an
  interrupted/unknown state, never an automatic retry.
- Cursor pages. Page reads return a bounded record list, a next cursor and a
  high-water mark; they never return an unbounded snapshot.

These names are proposals until the wiring lands. The CLI examples in the
README and skills that use them are marked as proposed on the same basis.
