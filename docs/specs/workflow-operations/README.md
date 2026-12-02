# AgentFlow workflow operations

These specifications extend the AgentFlow CLI and local daemon beyond 0.1.1.
The targets are reliable operation of workflows with hundreds of agents,
inspection after shutdown, selective recovery, and a reusable project setup.
The runtime remains Bun with OpenCode as the first adapter.

| Specification                                   | Scope                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| [Local state and configuration](local-state.md) | SQLite, workspace identity, configuration discovery, migration, and script snapshots |
| [Inspection and history](inspection.md)         | Phases, rounds, steps, logs, OpenCode transcripts and usage, artifact previews       |
| [Workflow lifecycle](lifecycle.md)              | Durable plans, checkpoints, live concurrency, approval, resume, retry and amendments |
| [CLI distribution](distribution.md)             | Built-in skill installation and updates from public npm                              |

## Compatibility

Preserve the 0.1.1 TypeScript/JavaScript script facade, public package exports,
explicit config and socket options, and JSON output of existing commands.
Add new RPC methods and optional fields. Changes to normalized workflows stay
in the workflow strategy or are expressed as generic engine capabilities.
Other strategies can declare different plan shapes. One run keeps one adapter.
The Beads module remains opt-in and its records stay in the target repository.

## Operator example

In the first terminal, trust the project config and start the daemon.

```sh
agentflow config trust ./agentflow.ts
agentflow serve
```

Run the workflow and inspect it in a second terminal.

```sh
agentflow run ./review.ts --name review-main
agentflow inspect review-main --follow
agentflow logs review-main --agent reviewer --level error
agentflow skill install --all --target codex --scope user
agentflow update --check
```

For mutation or automated inspection, capture and use the exact run ID.
Labels are for interactive discovery.

## Delivery order

1. Define local paths, config discovery, SQLite migrations, and the versioned
   inspection/event contracts. The OpenCode history bridge and packaging
   implementation can begin against these contracts independently.
2. Connect global run naming, script snapshots, diagnostic logs, process
   tracking and the read-only inspector. Ship a CLI with stable JSON and a
   human timeline before adding other clients.
3. Add durable plan orchestration, safe recovery, workflow templates, and
   partial artifact previews. Expose lifecycle mutations through both RPC
   and CLI with common semantics.

## Release acceptance

- On Linux and macOS, install from packed Bun workspaces outside the repo.
  Run an existing JS and TS script and a new durable workflow template.
- Exercise a synthetic workflow with 264 agents, 298 steps, 217 recorded
  rounds, and a subset of 17 failures. A terminal count must never imply all
  succeeded. Inspection distinguishes failure, blocking, skip and cancellation,
  and concurrent readers can reconnect by cursor without gaps or duplicates.
- Restart the daemon and the client independently. Reopen run detail with
  names, attempts, agent history and artifacts. Retry only the 17 failed
  steps and retain qualifying completed work with evidence and source lineage.
  A write with uncertain outcome remains visible for operator resolution.
- Verify OS and provider failure cases with synthetic inputs, including a 429,
  a daemon crash between effect admission and receipt, disk-full on log
  storage, config errors, and a failed package update. Verify old state can
  be opened or explicitly migrated. Run `bun run verify`.
- Update all affected package READMEs, skills, examples and human help. Upgrade
  historical docs that describe the 0.1.1 defaults once those defaults change.
