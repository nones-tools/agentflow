# Agent strategy

`agent(spec)` validates and deep-clones a serializable `AgentSpec`. It accepts
`id`, `prompt`, `cwd`, `profile`, `model`, `settings`, `strategy`, and
`strategyInput`. Unknown fields, invalid IDs, non-empty string violations,
non-JSON settings, circular values, and non-finite numbers are rejected.

`agentStrategy.compile({ agent, artifacts? })` returns a one-wave `RunPlan`
containing the normalized agent. Artifacts use the contract shape and are
validated for unique IDs, `json`/`text`/`file` types, boolean `required`, and
object `schema` values.
