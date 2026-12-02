# AgentFlow releases

The eight public npm workspaces are one lockstep release: they share a version, use exact internal pins (`workspace:*`), and are verified, packed and released together. One `release.yml` dispatch prepares the whole set, one npm action covers all eight archives, and one GitHub release carries all eight tarballs. See the [package map](../README.md) for the workspace names.

Preparing a release does not change versions. Every workspace `package.json`, the root manifest and `bun.lock` are updated by the version-bump change before the workflow runs.

## Verify locally

```sh
bun install --frozen-lockfile
bun run verify
bun run pack:check
bun run release:dry-run
bun run release:dry-run --package @nones/agentflow-core
```

`verify` checks formatting, types, imports, build, tests and package consumption. `pack:check` installs the tarballs in an isolated Bun project. `release:dry-run` performs the same pack and install smoke test as the release workflow for the whole set, or for one `--package`. These commands are read-only: they do not publish to npm, create tags or touch GitHub releases.

## Release the set

Run `release.yml` on `main` and choose:

- `npm: none` — only verify, pack and upload the Actions artifact.
- `npm: stage` — submit all eight verified archives to npm with the Trusted Publisher. The job prints one `npm stage approve <id>` command per package for the maintainer to approve across the set.
- `npm: publish` — publish all eight archives with the Trusted Publisher in dependency order.
- `github_release: true` — create or update the single GitHub suite release from the prepared archives. Combine it with any npm choice, or use it with `npm: none` when npm OIDC is unavailable.
- `version` — the expected lockstep version, defaulting to the version being released (currently `0.6.0`). Preparation fails unless every workspace manifest carries that one version.

A real npm or GitHub release requires the canonical `nones-tools/agentflow` repository and the `main` branch. The `concurrency` group is the fixed `release` lock, so two batches cannot interleave. npm staging or publication additionally requires `NPM_TRUSTED_PUBLISHER_ENABLED=1` in GitHub Actions variables; without it, run the GitHub-only path.

The `prepare` job checks out the dispatched commit, runs `bun run verify`, then packs and install-smoke-tests all eight workspaces. It guards the exact candidate and the lockstep version before writing anything: the commit must be the checked-out `HEAD`, all eight manifests must share `version`, and that version must equal the workflow input. It then writes one `.tgz` per workspace plus `checksums.txt` and `release.json`, and uploads them as `agentflow-release-<run_id>`.

`release.json` records the suite, version, commit, suite tag, the suite SHA-256 (the digest of `checksums.txt`) and one `name`, `version`, `asset`, `sha256` entry per workspace. Every consumer re-reads the downloaded archives and re-checks the package identity, lockstep version, commit, asset name, tarball SHA-256 and suite SHA-256 before using them, so the Actions artifact cannot drift from the verified checkout.

## npm publication

The npm job downloads the prepared artifact, verifies the whole batch and then walks the workspaces in dependency order: core first, then the providers, Beads, the strategies and finally the CLI. It preflights the registry before the first npm write. Each version must be absent or already present with a byte-identical tarball; anything else stops the batch. Re-running the npm job with the same prepared artifact after a partial publication is therefore safe: matching packages are reported and skipped, and the remaining packages continue. `checksums.txt` is in `sha256sum -c` format.

Staged runs surface each staging ID in the job summary and the run log. A staging receipt confirms upload only; approve the staged versions in dependency order and check the registry afterwards. The npm step uses GitHub OIDC and `npm publish`/`npm stage publish` with `--provenance`. No npm token, shared publish secret or token fallback is configured.

Configure the Trusted Publisher for every one of the eight package names on npm for owner `nones-tools`, repository `agentflow` and workflow `release.yml`, allowing the npm stage and publish actions used here. Use a GitHub-hosted runner, because provenance requires OIDC. If npm trust is not available for the batch (for example an npm `E403` response or a missing repository variable), run the workflow with `npm: none` and `github_release: true` so the GitHub suite release still ships the verified archives. A new package can also be staged and approved once by an authorized maintainer with npm 2FA, after which the Trusted Publisher covers future versions. [npm Trusted Publisher setup](https://docs.npmjs.com/trusted-publishers/) · [Approval on npm](https://docs.npmjs.com/staged-publishing/#approve-a-staged-package)

## GitHub suite release

The set has one tag and one GitHub release:

| Tag                | Assets                                                                                                                                                                                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agentflow-v0.6.0` | `nones-agentflow-core-0.6.0.tgz`, `nones-agentflow-opencode-0.6.0.tgz`, `nones-agentflow-codex-0.6.0.tgz`, `nones-agentflow-beads-0.6.0.tgz`, `nones-agentflow-strategy-agent-0.6.0.tgz`, `nones-agentflow-strategy-workflow-0.6.0.tgz`, `nones-agentflow-strategy-goal-0.6.0.tgz`, `nones-agentflow-0.6.0.tgz`, `checksums.txt`, `release.json` |

The GitHub release job depends on `prepare` and, when an npm action is selected, on npm success. A failed or unapproved npm batch never produces GitHub assets that look like a successful publication. With `npm: none`, the GitHub job is the deliberate GitHub-only path.

The command is idempotent. An existing release gets its assets replaced with `--clobber`, and a rerun re-verifies every archive first. A new release is created at the verified commit with GitHub-generated notes. When a previous suite tag exists (`agentflow-v0.5.0`), it is passed as `--notes-start-tag` so generated notes stay scoped to the suite. Prerelease versions are created with `--prerelease`; stable suites are marked repository Latest because they include the CLI. If the tag already exists, it must point at the verified commit.

Earlier per-package releases and tags (`agentflow-core-v0.1.0`, for example) are preserved. The suite tag is additive; do not move or delete historical tags or releases.

A local artifact verification does not exercise GitHub OIDC, create a tag or upload a release.
