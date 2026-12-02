# Durable workflow lifecycle

## Plans, checkpoints and templates

Introduce a serializable and versioned workflow plan with phase, round,
step, dependency, handler reference and declared input/output schemas.
Reuse the existing wave barrier as the default. Support deterministic
foreach expansion from stable item keys, and a persisted round decision
with goal evidence, reason and next permitted round. Bind script tasks and
verification gates to trusted versioned handlers registered by the daemon.
Persist plan, revision digest and ready work before admitting steps.
Existing arbitrary Bun scripts keep the current client-side facade, with
resume for admitted work. Full continuation is supported for durable plans
that are accepted by the daemon.

Support project and global workflow templates with a stable name, typed
parameters, template revision and resolved plan digest. Project templates
override global names. `agentflow workflow list` shows sources.
`agentflow workflow plan <name> --input <json|@file>` validates and previews
phases, model/profile, limits, and gates without admitting work or executing
arbitrary top-level source. `agentflow workflow run <name>` accepts the
plan with the same typed arguments. Optional approval is scoped to the
previewed digest and invalidated by edits. Isolate template discovery from
configuration discovery and preserve invocation CWD semantics.

## Operator actions

| Action                          | Required behavior                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `pause <run>`                   | Persist pause, stop new admissions, allow known in-flight steps to settle by default.                               |
| `resume <run>`                  | Reopen run admission and continue persisted ready steps. Existing `resume <run> <agent>` still addresses one agent. |
| `retry <run> --failed`          | Select eligible failed steps, start a new attempt, and reevaluate only affected downstream work.                    |
| `amend <run> --plan <file>`     | Preview a revision diff, explicitly apply it, preserve the old record and point it to the successor.                |
| `limit <run> --concurrency <n>` | Update the run cap without interrupting admitted work. Quota group capacity and cooldown still apply.               |

Persist change actor, timestamp, reason and old/new values. Effective
concurrency is constrained by both the run ceiling and the shared adaptive
group, with existing start pacing and fairness. A new cap below active
turns waits for completion. Model changes target queued work. Alternative
execution settings that alter step semantics are recorded in an amendment.
Maintain provider session affinity for existing turns.

## Graceful stop, shutdown and restart

Expose `agentflow stop <run>` as an operator pause that drains admitted
work. `agentflow continue <run>` resumes the persisted run using the
run-level `resume` semantics. A run explicitly stopped by the operator
remains stopped across daemon restarts. `cancel` keeps its terminal
semantics.

`agentflow shutdown [--grace <duration>]` and SIGINT/SIGTERM use the same
daemon lifecycle. Enter a draining state before inspecting active work.
Reject new admissions, continue read-only status and logs during the grace
period, and allow admitted agent, script and module steps to settle. Commit
each known result and all remaining checkpoint and receipt data before
releasing the SQLite connection and socket ownership. Concurrent shutdown
requests share the same operation. Surface checkpoint failures and grace
timeouts with a durable recovery reason or an explicit shutdown error.

At the deadline, preserve accepted or uncertain work for reconciliation.
Record provider session, turn, attempt and receipt identifiers when known.
Keep queued steps queued. A managed subprocess is only acted on while
AgentFlow owns it. Record exit status and whether it was terminated before
a conclusive result. Use the same recovery path after an abrupt daemon loss
such as SIGKILL or a host restart. Recovery cannot rely on a shutdown
handler having executed.

`agentflow restart` requests a drain, waits for the old daemon generation
to release its lock, and starts a compatible daemon against the same
database. Wait for readiness and report recovery, including unresolved
attempts. A CLI-managed daemon may restart using its registered launch
configuration. An embedded daemon exposes the same drain and recovery
contracts to its host process. A replacement daemon never steals a live
owner's lock or runs two schedulers against one database.

When the daemon starts, reconcile in-flight work before admitting dependent
steps. Reattach to a supported live provider session, import a proven
terminal outcome, or requeue only an attempt proven never to have been
admitted. Preserve finished results, artifacts, session IDs, and order.
Keep unknown side effects interrupted with evidence visible in `inspect`
and `logs`. Continue eligible queued work automatically unless the
operator stopped the run. Recovery and continuation use the persisted plan
and registered handlers. They never execute a legacy script's top-level
code again.

## Retry and amendment safety

Store immutable attempts, stable step keys, operation/receipt IDs,
effective config, status, result checks and output digests. Couple writes
to state/events transactionally. A receipt lost after native admission
causes reconciliation or an interrupted state. Do not retry uncertain
side effects from agent, script or module steps automatically. An operator
resolution records evidence and requires an explicit decision before a new
attempt. Confirmed admission rejections retain current retry behavior.

A retained result needs matching step semantics, relevant declared inputs,
effective execution settings, dependency and artifact digests, and satisfied
verification. Changes invalidate affected descendants. Preserve evidence
and source run/attempt references for reused results. Model edits may
explicitly target pending work only. Completed steps retain their original
model and evidence. A superseded run remains inspectable and receives no
new work. Do not mark the predecessor superseded until its successor is
durable and the admission handoff is committed.

## Acceptance

Exercise pause and late completion, restart during pause/amend, duplicate
operator calls, concurrent append/seal, failed-only retry, dependency
invalidation, missing artifact, unknown receipt and explicit resolution.
Run process-level SIGTERM with work that finishes within the grace period
and with work that exceeds it. Kill a daemon during admission and again
after a receipt was persisted. Restart with the same state and verify
continued progress, unchanged terminal outputs, no duplicated provider
submission, preserved operator stop, and a visible blocker for an unknown
effect. Cover a managed script or module step in addition to provider turns.
Run a deterministic repeated workflow until an independently verifiable
criterion is met. Verify that a bad gate and a cancelled phase remain
visible and that the previous revision is readable after restart.
