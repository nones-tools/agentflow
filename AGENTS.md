# AgentFlow

AgentFlow runs local agent workflows on Bun. Use the repository's Beads board for task tracking. Read [SPEC.md](SPEC.md) for runtime contracts and [README.md](README.md) for the public entry points.

## Workspace rules

- Use the Bun version in `package.json`. Run `bun install --frozen-lockfile` and `bun run verify` from the workspace root before marking work complete.
- Import across workspaces by the public `@nones/agentflow*` package names. Keep relative JavaScript and TypeScript module specifiers extensionless. Keep extensions in package export targets and concrete filenames such as `agentflow run workflow.ts`.
- Prefer Bun and Web APIs for networking, I/O, subprocesses, storage and tests. When Bun has no equivalent, use only the compatibility built-in needed to preserve the operation's semantics, such as filesystem ownership, symlink checks, or exclusive file creation.
- Keep CLI stdout suitable for scripts. Preserve public command arguments, output shapes, exports and runtime protocol unless the task explicitly changes them.
- Each workspace is a separate npm package with its own version. Do not add a root lockstep version, a coordinated tag or a single all-package publish. Release and CI validate one workspace per run.
- Use Bun for development, build, tests, formatting and packing. Node/npm appear only in the CI npm OIDC/provenance step, plus a documented first-publication bootstrap by an authorized maintainer when npm requires it. Never add an npm token, shared publish secret or token fallback.
- **Every change to a public package or module API must update the affected skills in `skills/` in the same change.** This includes renamed imports, exports, CLI commands and flags, configuration, defaults, module operations, payloads and permissions. Review each skill and example for affected calls and verify them against the relevant public entry point.
- Keep `README.md`, `SPEC.md`, `docs/`, `skills/` and `test/README.md` aligned with the code. Run the local skill validator after changing a skill.
- Run the packed-consumer smoke test for changes to package exports, dependencies, examples used by consumers, or release tooling.
- Track changes in this repository. A local verification run does not publish packages or synchronize Git or Beads remotes. Push, tag and publish only when authorized.
