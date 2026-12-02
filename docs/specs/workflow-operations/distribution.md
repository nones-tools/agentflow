# Skill installation and CLI updates

## Bundled skills

`agentflow skill list [--json]` reports the packaged skills and supported
destinations. `agentflow skill install [name|--all] --target codex|opencode
[--scope user|project] [--dry-run]` installs the release-matched skill files
and their references without a network request. Target adapters own the
actual discovery path. Verify against installed instructions and documented
agent locations. Expose a private test target root without changing home.
Resolve the source from the installed CLI package. The canonical repository
source remains `skills/`. Integrate packaging so the npm archive includes
the skill tree from that source and validates its manifest in packed tests.
For Codex user scope, use `$CODEX_HOME/skills` when explicitly set and
`~/.agents/skills` by default. Codex project scope uses `.agents/skills`
under the selected project. OpenCode uses `~/.config/opencode/skills`
and the project's `.opencode/skills`. The tests must prove that the target
discovers the installed skills. Failed installs report their selected path.
[Codex skill example](https://developers.openai.com/cookbook/examples/codex/iterating-development-workflows-with-codex) · [OpenCode skill discovery](https://opencode.ai/docs/skills/)

Track managed paths, checksums and installed version in
`~/configs/nones/agentflow/skills/manifest.json`. Identical reinstall is a
no-op. A version upgrade updates only managed files that still match their
recorded digest. Report conflicts with user changes and require explicit
replacement with backup. Enforce destination boundaries and reject symlink
escapes. Preserve references relative to each skill and update them
atomically. Export machine-readable summaries for automation.

## Update command

`agentflow update [--check] [--version <semver>] [--with-skills]` resolves
the stable public npm tag or the requested exact version for
`@nones/agentflow`. `--check` reports current, available, and channel without
installing. The explicit command updates a Bun global installation in its
actual install root using Bun and exact package/args. Workspaces and local
installs get the corresponding command and a clear diagnostic instead of
mutating project dependencies. Network, version lookup, content integrity
and minimum runtime failures must preserve the previous usable CLI.

Stage a clean candidate, run its version/help smoke check before activation,
and verify the executable resolves to the intended global installation.
Keep a recoverable prior version or documented restoration transaction.
Never interpolate registry data into a shell command. Use npm dist integrity
and explicit registry origin, bounded requests, and strict version parsing.
Handle a concurrent update with an install lock. If the daemon is older,
report compatibility and restart requirements while preserving active runs.
Use protocol negotiation before admin operations. Skills can update in the
same invocation with `--with-skills`. Apply the same conflict rules.
An optional, rate-limited update check may be enabled in the global config.
It does not apply package changes until the explicit update command.

## Acceptance

Test a packed CLI outside the workspace: list and install all three skills
into isolated targets, verify references, reinstall, upgrade a managed file
and protect a locally edited file. Check and update from a fixture npm
registry with two versions, test invalid manifest/integrity and an offline
failure, and prove the old executable remains usable. Verify real public
npm check read-only and preserve the independent workspace publish pipeline.
