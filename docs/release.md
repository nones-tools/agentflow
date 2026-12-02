# AgentFlow releases

The eight public npm workspaces are one lockstep release: they share a version, use exact internal pins (`workspace:*`), and are verified, packed and released together. Pushing a version bump to `main` on the canonical `nones-tools/agentflow` repository automatically publishes the whole set and creates the GitHub release. A manual `release.yml` dispatch remains available for dry runs and recovery. One preparation covers all eight archives, one npm action publishes them, and one GitHub release carries all eight tarballs. See the [package map](../README.md) for the workspace names.

## Version bump

Automatic releases are driven only by the lockstep version. Update the root `package.json`, all eight workspace manifests and `bun.lock` in one change, then merge that change to `main` on `nones-tools/agentflow`:

- a version increase (for example `0.6.0` → `0.7.0`) publishes all eight packages and creates or updates `agentflow-v0.7.0` with no approval step;
- an unchanged version skips packing, npm and GitHub, so ordinary documentation or feature pushes run only the small plan job;
- a version decrease, or any disagreement between the root and workspace versions, fails the plan with a clear error before anything is built.

The suite tag is immutable. `agentflow-v0.6.0` already points at commit `21ef263`; a later same-version change must not try to re-release `0.6.0`, and a release whose tag points at another commit fails. Bump the version for every new release.

Preparing a release does not change versions. The version-bump change owns every manifest, `bun.lock` and the release version before the workflow runs.

## Verify locally

```sh
bun install --frozen-lockfile
bun run verify
bun run pack:check
bun run release:dry-run
bun run release:dry-run --package @nones/agentflow-core
```

`verify` checks formatting, types, imports, build, tests and package consumption. `pack:check` installs the tarballs in an isolated Bun project. `release:dry-run` performs the same pack and install smoke test as the release workflow for the whole set, or for one `--package`. These commands are read-only: they do not publish to npm, create tags or touch GitHub releases.

## Automatic release on main

`release.yml` runs on every push to `main`. Its `plan` job compares the lockstep version at the pushed commit (`github.sha`, checked out as `HEAD`) with the version at the previous commit (`github.event.before`), reading the root manifest and all eight workspace manifests at both commits:

- version increased → `prepare`, npm and GitHub run, using the version from the plan;
- version unchanged → `prepare`, npm and GitHub are skipped;
- version decreased or the root/workspace versions disagree → the plan job fails.

Automatic push releases run only on `nones-tools/agentflow`; a fork's push skips the plan. On the canonical repository the event must target `refs/heads/main`, its before/after commits must be full SHAs, and the checked-out `HEAD` must equal the pushed commit. The plan fails rather than guessing when the previous commit is missing or the event input is malformed. Manifest contents come from the checked-out commit and `git show` on the previous commit, not from event payload data.

### Concurrency and rapid bumps

The plan job is not in a release lock, so a same-version documentation push only plans and skips; it cannot supersede a queued release. The npm job is globally serialized in the `release-npm` concurrency group with `queue: max`, so up to 100 pending npm jobs wait instead of replacing one another. The GitHub asset job uses its own `release-github-<version>` group with `queue: max`, so asset upload for one version cannot supersede a pending npm publish for another version.

GitHub processes pending jobs first-in-first-out by the time each job started waiting, not by commit order, and does not guarantee ordering when start times differ. npm publication passes an explicit `--tag latest` (or `next` for prereleases), so two simultaneous version bumps could promote an older version after the newer one. Keep exactly one version bump in flight: wait for its release to finish and confirm the npm versions and suite tag before pushing the next bump. If a second bump was already pushed, inspect the `latest`/`next` dist-tags and recover missing package versions with an exact-SHA rerun (below); correct misordered dist-tags separately, because the rerun verifies and skips versions that already exist.

## Manual dispatch: recovery and dry run

Run `release.yml` on `main` and choose:

- `npm: none` — only verify, pack and upload the Actions artifact. With `github_release: false` this is the dry run.
- `npm: stage` — submit all eight verified archives to npm with the Trusted Publisher. The job prints one `npm stage approve <id>` command per package for the maintainer to approve across the set.
- `npm: publish` — publish all eight archives with the Trusted Publisher in dependency order. This is the same action the automatic path uses.
- `github_release: true` — create or update the single GitHub suite release from the prepared archives. Combine it with any npm choice, or use it with `npm: none` when npm OIDC is unavailable.
- `version` — the expected lockstep version. Leave it empty to use the checked-out version. A non-empty value must match the root and all eight workspace manifests exactly.

A real npm or GitHub release requires the canonical `nones-tools/agentflow` repository and the `main` branch. A dry run may be dispatched outside that repository or branch. npm staging or publication additionally requires `NPM_TRUSTED_PUBLISHER_ENABLED=1` in GitHub Actions variables; without it, run the GitHub-only path with `npm: none` and `github_release: true`.

For an exact-SHA rerun, use **Re-run all jobs** (or **Re-run failed jobs**) on the failed workflow run: GitHub reuses the original commit and event inputs. For a fresh dispatch, run `release.yml` on `main` while `HEAD` is the commit that carries the release version, and pass the remaining actions, for example `npm: publish`, `github_release: true` and the same `version`. The jobs re-verify the prepared archives; npm treats a byte-identical existing version as already published and continues with the rest, so partial runs are safe to repeat and fill in missing package versions. Such a rerun does not restore dist-tags for versions that were already published: correct misordered `latest`/`next` tags separately. The GitHub command is idempotent and updates an existing release with `--clobber`. Do not push same-version changes before recovery finishes, because the dispatch checks out the current `main` head and the immutable suite tag must still point at the released commit.

The `prepare` job checks out the planned commit, runs `bun run verify`, then packs and install-smoke-tests all eight workspaces. It guards the exact candidate and the lockstep version before writing anything: the commit must be the checked-out `HEAD`, all eight manifests plus the root must share `version`, and that version must equal the plan. It then writes one `.tgz` per workspace plus `checksums.txt` and `release.json`, and uploads them as `agentflow-release-<run_id>`.

`release.json` records the suite, version, commit, suite tag, the suite SHA-256 (the digest of `checksums.txt`) and one `name`, `version`, `asset`, `sha256` entry per workspace. Every consumer re-reads the downloaded archives and re-checks the package identity, lockstep version, commit, asset name, tarball SHA-256 and suite SHA-256 before using them, so the Actions artifact cannot drift from the verified checkout.

## npm publication

The npm job downloads the prepared artifact, verifies the whole batch and then walks the workspaces in dependency order: core first, then the providers, Beads, the strategies and finally the CLI. It preflights the registry before the first npm write. Each version must be absent or already present with a byte-identical tarball; anything else stops the batch. Re-running the npm job with the same prepared artifact after a partial publication is therefore safe: matching packages are reported and skipped, and the remaining packages continue. `checksums.txt` is in `sha256sum -c` format.

Staged runs surface each staging ID in the job summary and the run log. A staging receipt confirms upload only; approve the staged versions in dependency order and check the registry afterwards. The npm step uses GitHub OIDC and `npm publish`/`npm stage publish` with `--provenance`. No npm token, shared publish secret or token fallback is configured.

Configure the Trusted Publisher for every one of the eight package names on npm for owner `nones-tools`, repository `agentflow` and workflow `release.yml`, allowing both the npm stage and **npm publish** actions. The automatic path uses publish; staging remains a manual option. Set `NPM_TRUSTED_PUBLISHER_ENABLED=1` in the repository Actions variables. Use a GitHub-hosted runner, because provenance requires OIDC.

A newly configured Trusted Publisher expires if it is not used within two days (npm's trust window). After saving the trust, make the first verified publish promptly: merging a version bump triggers it automatically, or dispatch `npm: publish` with `github_release: true` for an already-verified commit. If the trust expires, reconfigure it and dispatch recovery for the same commit and version. If npm trust is not available for the batch (for example an npm `E403` response or a missing repository variable), run the workflow with `npm: none` and `github_release: true` so the GitHub suite release still ships the verified archives. A new package can also be staged and approved once by an authorized maintainer with npm 2FA, after which the Trusted Publisher covers future versions. [npm Trusted Publisher setup](https://docs.npmjs.com/trusted-publishers/) · [Approval on npm](https://docs.npmjs.com/staged-publishing/#approve-a-staged-package)

## GitHub suite release

The set has one tag and one GitHub release:

| Tag                | Assets                                                                                                                                                                                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agentflow-v0.6.0` | `nones-agentflow-core-0.6.0.tgz`, `nones-agentflow-opencode-0.6.0.tgz`, `nones-agentflow-codex-0.6.0.tgz`, `nones-agentflow-beads-0.6.0.tgz`, `nones-agentflow-strategy-agent-0.6.0.tgz`, `nones-agentflow-strategy-workflow-0.6.0.tgz`, `nones-agentflow-strategy-goal-0.6.0.tgz`, `nones-agentflow-0.6.0.tgz`, `checksums.txt`, `release.json` |

The GitHub release job depends on `prepare` and, when an npm action is selected, on npm success. With `npm: stage`, a successful staging upload is enough for the GitHub job to attach assets, so the GitHub release can exist before npm approval makes the versions live; staged versions stay invisible to installs until approved. A failed npm job still blocks the GitHub job. With `npm: none`, the GitHub job is the deliberate GitHub-only path. Automatic version-bump releases use the same dependency order.

The command is idempotent. An existing release gets its assets replaced with `--clobber`, and a rerun re-verifies every archive first. A new release is created at the verified commit with GitHub-generated notes. When a previous suite tag exists (`agentflow-v0.5.0`), it is passed as `--notes-start-tag` so generated notes stay scoped to the suite. Prerelease versions are created with `--prerelease`; stable suites are marked repository Latest because they include the CLI. If the tag already exists, it must point at the verified commit.

Earlier per-package releases and tags (`agentflow-core-v0.1.0`, for example) are preserved. The suite tag is additive; do not move or delete historical tags or releases.

A local artifact verification does not exercise GitHub OIDC, create a tag or upload a release.
