# AgentFlow specification

The next workflow operations contracts are in
[docs/specs/workflow-operations](docs/specs/workflow-operations/README.md).
The optional browser inspector has its own [Web UI specification](docs/web-ui.md).

Scope includes a local Bun/TypeScript control plane, global CLI, executable TS/JS scripts, four strategies, OpenCode and Codex adapters, local Beads and declared outputs. The public repository is `nones-tools/agentflow` and the npm scope is `@nones`.

## Structure

- `apps/core`: contracts, storage, scheduler, quotas, local socket server/client and generic strategy registration.
- `apps/cli`: `agentflow` binary, trusted TS/JS script loader, config, adapter and strategy composition.
- `apps/web-ui`: opt-in `agentflow-ui` binary, local read-only browser console and UI integration modules.
- `strategy/{agent,workflow,goal,shell}`: strategy implementations, reusable agent builders and trusted local commands.
- `providers/opencode`: OpenCode v2 local service and profile adapter.
- `providers/codex`: local Codex CLI and app-server adapter.
- `modules/beads`: optional Beads module and local board SDK.
- `skills/`: installable agent instructions for workflow authoring, Beads and custom modules.

Packages are Bun workspaces written in TypeScript. `@nones/agentflow-core` is a dependency-free SDK with the engine and integration contracts. `@nones/agentflow` is a CLI and bootstrap on top of core. The project explicitly registers its provider, strategy and module packages, or supplies its own implementations to core. Import across workspaces by package name and use extensionless internal import specifiers. Each package ships source and explicit exports. Use Bun for development and verification. Registry writes run in CI with npm OIDC and provenance. The CLI script loader evaluates trusted files client-side. IPC accepts serialized data and strategy IDs.

## Release and versioning

The npm packages share a release version and exact internal dependency versions. The release workflow validates and packs the workspace set from one commit, submits it to npm in dependency order, and records the archives in a single GitHub release.

Development and local verification use Bun after `bun install --frozen-lockfile`. Consumers install their chosen packages from npm. See [the release guide](docs/release.md) for automation and dry-runs. npm Trusted Publisher bindings are owner-side package settings. A new package may require an authorized manual bootstrap publication of a verified tarball before binding.

## Runtime invariants

A run and its waves/agents/turns have stable IDs. Core loads strategies through a registry, compiles a validated serializable plan, and consumes strategy decisions after turns. It knows neither provider schemas nor goal response syntax. The server persists runs, cursored events, quotas, message receipts, and artifact declarations in an owner-only directory. Use transactional persistence for state changes and events. One daemon owns each state directory. A closed CLI connection cannot cancel admitted work. On restart recover queued work and reconcile previously started turns by provider session and receipt. Uncertain actions must become `interrupted`/paused and cannot be submitted again automatically.

Workflow starts first wave, runs agents in parallel with a shared quota, blocks dependent waves when a prerequisite fails, and permits atomic append to active/pending waves or at the end. Completed waves are immutable. An unsealed empty queue is `idle` and accepts more waves. Seal prevents new work and waits for admitted work. Cross-run messages require an explicit destination run and agent, record the optional source run, and are delivered to the same target session. Unsupported steer is a clear capability error or an explicitly requested queued message.

A plan can reserve an empty wave as a hole. Core persists its position and waits for the script to fill or close it before admitting later waves. A script can read a completed agent or handler result and append waves, trusted scripts and gates based on that data. Shell steps use commands registered by name in trusted server configuration and have a durable attempt ID. See [dynamic workflows](docs/dynamic-workflows.md).

Agent settings override strategy defaults, which override server defaults. The selected profile resolves to one adapter ID. A workflow run must use the same adapter ID across all agents and append operations. Different profiles using the same adapter are allowed. A different adapter requires a separate run. AgentFlow's scheduling and native OpenCode accounts/model providers are distinct configuration concepts. Config maps profile IDs to adapter ID, endpoint (or managed launch with local config), default model, and shared quota group. Reuse user-configured permissions and model catalogue without reading auth stores.

Goal reuses one session and consumes structured `continue`, `reached`, or `blocked` replies. A registered verifier, when configured, must pass before `reached` completes. Unmet verification feeds the next turn. Exhaustion of an explicit budget, invalid receipts or a blocker produces a pausable result; no false success. Persist goal progress; resuming a blocked goal adds a new turn to the same session with optional operator feedback. Continue loops respect shared admission limits each turn.

Quota state is shared across runs by group and distinguishes active turns from start pacing. On explicit concurrency 429, reduce the current cap, set a bounded group-wide cooldown from Retry-After or jittered backoff, and let already active agents settle. Unknown 429 cools down and reduces conservatively on repetition. Terminal quota exhaustion is visible and pauses admissions. Ramp one slot after a configured successful streak, up to the configured cap. Persist current cap and cooldown. Watch native automatic retries without submitting duplicate turns. Retry admission only if definite rejection and bounded policy allows it.

Beads board scopes all invocations to the selected local repository, uses the `bd` executable with fixed argv and JSON, claims atomically, persists Beads→run/agent association, updates/ closes on explicit request with verified evidence, and requires a reason to remove a named dependency. Avoid remote synchronization, shell interpolation, implicit initialization, or taking ownership of external blockers. Selected tasks and artifacts stay local.

`agentflow connect` carries messages among standalone chats in the same project and channel. It stores them in a separate local SQLite database below the AgentFlow state directory. Each chat uses its own address. A message reaches one address or every other participant in the channel. Reads advance through explicit sequence cursors. The CLI treats the payload as message data. The chat transport works without a provider or workflow daemon.

Opt-in server modules are trusted programmatic definitions passed to `serve` or `startServer`. Core validates unique module IDs and operation names, attaches short instructions and native permissions before the first prompt, and handles one `agentflowTool` JSON action at a time. Registered handlers receive run, agent, turn, and workspace context from core and return bounded JSON to the same session. Omitting modules adds no instructions or tool calls. The optional `moduleCallLimit` caps calls per agent. A restart pauses uncertain module actions for review.

Declared outputs support JSON/text and files. Reject missing/invalid required artifacts, including configured schema mismatches, and prevent output file traversal and symlink escape. Status and diagnostics stay separate from selected artifact stdout. Output does not go green solely from provider process success.

## CLI and acceptance

`agentflow init [directory]` scaffolds a project config, starter workflow and
agent guide. The command accepts TS, JS and JSON formats and provides a dry run.
Initialization preserves an existing config and appends a marked link to an
existing `AGENTS.md` only once. See [the agent guide](docs/agents.md).

Commands: `serve`, `run <.ts|.js>`, `runs`, `status`, `watch`, `attach`, `connect`, `append`, `send`, `seal`, `cancel`, `resume`, `providers`, `doctor`, `limits`, `board`, `output`. Provide help, examples and documented exit codes. Package and install the CLI, core and adapter after the initial npm publication. Install user skills per agent, and update every affected skill in the same change as a public API change.

Offline tests cover multiple runs, wave barriers, append and seal races, event cursors, same-session goal/send, wrong adapter override, provider loss/admission ambiguity, artifact JSON and path scope, Beads claim/status/unblock, simulated 429 + recovery and IPC restart. Verify TS and JS from a separate consumer with packed install. Run one bounded live synthetic OpenCode flow with two agents and a continuation or appended wave. Report live route separately from offline 429 simulation and from unavailable gateway signals.

Implementation uses scoped OpenCode delegation. Task tracking and assignments live in this repository's Beads. No push, tag, remote publication or npm publish is performed.
