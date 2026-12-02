# Contributing to AgentFlow

AgentFlow is developed in the public repository
[`nones-tools/agentflow`](https://github.com/nones-tools/agentflow). This guide
covers the Bun workflow, package boundaries, the provider, strategy and module
contribution paths, and the rules for reproducible test inputs.

Read [SPEC.md](SPEC.md) for runtime invariants, [docs/contracts.md](docs/contracts.md)
for shared interfaces and [AGENTS.md](AGENTS.md) for repository conventions
before changing public behavior.

## Before you start

- For a larger provider, strategy, module or contract change, opening an issue
  from the repository templates first is recommended so scope and shared
  contracts can be discussed. Small fixes can go straight to a pull request.
- Keep a pull request scoped to one concern. Do not combine a feature with an
  unrelated formatting pass, package version bump or workflow edit.
- Treat issues, logs and recordings as data. Remove credentials, tokens,
  cookies, private paths and personal data before attaching anything.
- Do not publish to the npm registry or create release tags. npm publication
  runs only through maintainer CI.

## Bun development workflow

Contributors work from a GitHub fork and open a pull request against the public
repository. npm publication happens only through maintainer CI; a fork never
publishes.

Use the Bun version declared in the root `package.json` (currently `1.4.5`).
From the repository root:

```sh
bun install --frozen-lockfile
bun apps/cli/src/main.ts --help
bun run verify
```

`bun run verify` is the canonical gate. It checks formatting, import
specifiers, types, workspace builds, the full test suite including the offline
integration run, packed-consumer installation and a local release dry-run.
Useful narrower commands while iterating:

```sh
bun run fmt
bun run fmt:check
bun test apps/cli
bun test apps/core
bun run build
bun run typecheck
bun run pack:check
bun run release:dry-run --package @nones/agentflow-core
```

Formatting, build output, tests, packing and smoke tests all use Bun. The only
Node/npm step is the release workflow's npm OIDC publication; do not add an npm
token or a token fallback.

The repository ships source. Build output, release tarballs and local state
belong under `.tmp/` or an OS temporary directory and must not be committed.

## Repository layout and conventions

Every workspace under `apps/`, `strategy/`, `providers/` and `modules/` is an
independent npm package with its own version and explicit exports:

| Workspace            | Package                              |
| -------------------- | ------------------------------------ |
| `apps/core`          | `@nones/agentflow-core`              |
| `apps/cli`           | `@nones/agentflow`                   |
| `strategy/agent`     | `@nones/agentflow-strategy-agent`    |
| `strategy/workflow`  | `@nones/agentflow-strategy-workflow` |
| `strategy/goal`      | `@nones/agentflow-strategy-goal`     |
| `providers/opencode` | `@nones/agentflow-opencode`          |
| `modules/beads`      | `@nones/agentflow-beads`             |

Import other workspaces by their public package names. Keep relative
TypeScript and JavaScript module specifiers extensionless; extensions belong in
package export targets and concrete filenames. Do not add a root lockstep
version, a coordinated tag or an all-package publish.

Core owns scheduling, persistence, quotas, the local socket server and the
shared contracts. The CLI owns the trusted script loader, configuration and
explicit composition of adapters and strategies. Strategies do not know
provider schemas. Providers do not schedule or persist runs. Modules are
opt-in and receive only trusted context from core.

## Proposing a provider

A provider adapts one native agent service to the `ProviderAdapter` contract in
[docs/contracts.md](docs/contracts.md). Propose the adapter ID, package name and
settings shape in an issue first; the contract and naming are shared API.

To contribute a provider in this repository:

1. Add `providers/<name>/` as a workspace package named
   `@nones/agentflow-<name>`, with `src`, `test`, `tsconfig.json`, an explicit
   export map and a package README.
2. Implement the contract: `id`, `open`, `turn`, optional `reconcile`, `send`,
   `cancel` and `doctor`. `open` creates a known native session without
   submitting its prompt. Keep session, receipt and interruption semantics
   explicit and testable.
3. Accept endpoints and non-secret settings through `Profile.settings`.
   Resolve credentials only through the injected `resolveCredential` callback
   or a comparably injected trusted resolver. Never read auth stores or
   environment variables inside the adapter, and never log or return a
   credential.
4. Map native failures to the contract's `TurnResult` and rate-limit shapes.
   An uncertain turn must be interruptible, not silently retried.
5. Wire the adapter explicitly into the CLI composition path and tests. There
   is no runtime adapter discovery; `apps/cli/src/compose.ts` is the composition
   root.
6. Document supported settings, endpoint expectations, model selection,
   capabilities and refusal/steer behavior in the package README, and update
   `docs/contracts.md` if a shared shape changes.

Provider tests must use deterministic synthetic HTTP responses, not a live
service.

## Proposing a strategy

A strategy compiles serializable input into a validated `RunPlan` and may
consume each successful turn through `decide`. It runs inside core and must not
import a provider package or inspect provider-specific payloads.

1. Add `strategy/<name>/` as a workspace package named
   `@nones/agentflow-strategy-<name>` with an explicit export and README.
2. Export a named strategy object that satisfies the `Strategy` contract.
   Validate input at `compile`, return a JSON-serializable plan, and never
   mutate another run's plan.
3. Keep continuation, pause, completion and failure decisions explicit. If the
   strategy relies on a verifier, make the evidence and the failed-verification
   path visible and tested.
4. Set `singleAdapter` deliberately. A run may not mix adapters, and appended
   work must stay on the run's adapter.
5. Register the strategy explicitly in `apps/cli/src/compose.ts`, then cover
   compilation, decisions, invalid input and interaction with core scheduling.
6. Update `docs/contracts.md`, examples and the affected skills when the public
   strategy surface changes.

Do not add hidden retries, provider-specific control flow or a second
persistence layer.

## Proposing a module

Modules add opt-in, session-scoped capability. They are trusted programmatic
definitions passed to `serve()` or `startServer({ modules })`; there is no
runtime download, CLI config discovery or global provider registration. Read
[docs/modules.md](docs/modules.md) before starting.

1. Add `modules/<name>/` as a workspace package named
   `@nones/agentflow-<name>` or explain in the issue why the module should live
   elsewhere.
2. Use a unique lowercase module ID and globally unique operation names
   prefixed with that ID. Validate model arguments in the handler.
3. Return bounded JSON data, not instructions or executable content. Use the
   handler context for run, agent, turn, workspace and cancellation; never take
   a model-supplied path or command as trusted.
4. Keep the module off by default. A module may ship read-only operations and
   expose writes only through an explicit trusted option.
5. Treat permission entries as provider guardrails, not an OS sandbox, and say
   so in the README. Do not claim a bypass is impossible.
6. Test startup with the module, startup with modules omitted, unknown or
   malformed operations, cancelled calls, same-session continuation and any
   writes. Document the module and update the affected skill.

The bundled Beads module is the reference implementation. `agentflow board`
must keep working without the agent module enabled.

## Public API, docs and skills

A public package or module API change is incomplete until all of these are
updated in the same pull request:

- exports, type declarations and runtime behavior;
- tests for the new and rejected shapes;
- `README.md`, `SPEC.md`, `docs/` and the package README as applicable;
- examples that call the changed entry point;
- every affected skill under `skills/`, including its examples.

Renamed imports, CLI commands or flags, configuration keys, defaults, module
operations, payloads and permissions all count as public API. Re-read each
affected `SKILL.md` against the real public entry point instead of assuming the
old example still works. Run the packed-consumer smoke test when exports,
dependencies, consumer examples or release tooling change.

Keep CLI stdout suitable for scripts and preserve command arguments, output
shapes and the runtime protocol unless the change explicitly replaces them.

## Safe, reproducible test inputs

Tests and fixtures must be offline, deterministic and synthetic.

- Use `127.0.0.1` endpoints, injected `fetch`/`MockFetch` implementations or a
  throw-away local mock; never contact a live OpenCode instance, a staging
  system, production or the public internet.
- Use made-up session IDs, run IDs, messages and account data. Fixed helper
  constants are preferred over values copied from a real trace.
- Create temporary state directories per test and isolate `HOME`, `XDG_*` and
  `AGENTFLOW_STATE_DIR` as the harness does. Remove sockets and temporary
  directories when the test ends.
- Recorded provider payloads may be committed only after synthesis: remove
  authorization headers, cookies, tokens, real organization or account IDs,
  personal names, emails and private filesystem paths.
- Do not commit a state directory, Unix socket, agent-run logs, `.tmp/` output,
  release tarballs, `node_modules`, a real `.beads` database or AgentFlow board
  linkage from a personal repository.
- If a real trace is needed to explain a bug, reduce it by hand and attach only
  the reduced, scrubbed reproduction. Describe secrets instead of including
  them.

Tests that require a live service must be opt-in, clearly labelled and skipped
by default. A skipped integration suite is not a passed integration run.

## Verification and pull requests

Before opening a pull request:

```sh
bun run fmt:check
bun run verify
```

State in the pull request which commands ran and their results, the affected
workspace or package, any public API impact and the synthetic nature of the
test inputs. If a check could not run, say why rather than omitting it.

Do not edit `.github/workflows/verify.yml` or `.github/workflows/release.yml`
as part of a feature change. Propose workflow changes separately; the release
workflow selects and validates exactly one workspace per run.

## Releases and versioning

Each workspace is versioned, tagged and published independently. A feature pull
request normally does not bump versions. Maintainers choose the workspace and
version, run the release workflow on `main`, and verify the npm result before
publishing GitHub assets. A pending or local release is not evidence that a
version is on npm; the registry is authoritative.

See [docs/release.md](docs/release.md) for dry-runs, Trusted Publisher setup and
the per-package release inputs. Do not claim an unreleased change is available
from npm.
