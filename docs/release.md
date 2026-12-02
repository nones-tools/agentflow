# AgentFlow releases

Each Bun workspace owns its npm package version. Bump the target workspace's `package.json` when releasing it. Bun packs `workspace:^` dependencies as caret ranges based on their checked-out versions. See the [package map](../README.md) for all workspace names.

The workflows follow the separate verification, npm and GitHub release jobs in `nones-mcp`. [Reference verify run](https://github.com/nones-tools/nones-mcp/actions/runs/45843945510), [reference npm release](https://github.com/nones-tools/nones-mcp/actions/runs/45841542324).

## Verify locally

```sh
bun install --frozen-lockfile
bun run verify
bun run pack:check
bun run release:dry-run --package @nones/agentflow-core
```

`verify` checks formatting, types, imports, build, tests and package consumption. `pack:check` installs the tarballs in an isolated Bun project. `release:dry-run` selects one workspace and checks its release artifact locally. These commands are read-only: they do not publish to npm, create tags or touch GitHub releases.

## Release one workspace

Run the `release.yml` workflow on `main` and choose `package` plus one of:

- `publish: true` — publish the package to npm with the Trusted Publisher, then create or update its GitHub release only if npm publication succeeded.
- `stage: true` — submit the verified package to npm via the Trusted Publisher. Approve it with npm 2FA after the job prints the staging ID. Use `github_release: true` as well if a GitHub Release should carry the verified artifact while npm approval is pending.
- `publish: false`, `github_release: true` — create or update only the GitHub release while the npm job is skipped. This is the opt-in bootstrap path for GitHub assets.
- All three `false` — verify, pack and upload an Actions artifact.

Select one of direct publication or staging. For staged versions, approve
packages in dependency order. A staging receipt confirms upload only.
Check npm availability again after the maintainer's approval.

A real npm or GitHub release requires the canonical `nones-tools/agentflow` repository and the `main` branch. npm publication additionally requires `NPM_TRUSTED_PUBLISHER_ENABLED=1` in GitHub Actions variables. The `prepare` job packs and smoke-tests the selected workspace, then uploads `package.tgz` and `release.json` with its name, version, commit SHA, tag, asset name and SHA-256. A publishing run also checks that the package's dependency ranges are available on npm. Stable versions get the `latest` npm tag and prereleases get `next`.

When `publish` is `true`, the GitHub release job depends on both `prepare` and `npm` and requires npm success. A failed npm job never produces GitHub assets that look like a successful publication. The `github_release` input without `publish` deliberately bypasses that dependency because the npm job is skipped during bootstrap.

## GitHub release assets

Each workspace gets its own tag and release, independent of other packages:

| Workspace                | Example tag              | Example asset                     |
| ------------------------ | ------------------------ | --------------------------------- |
| `@nones/agentflow-core`  | `agentflow-core-v0.1.0`  | `nones-agentflow-core-0.1.0.tgz`  |
| `@nones/agentflow`       | `agentflow-v0.1.0`       | `nones-agentflow-0.1.0.tgz`       |
| `@nones/agentflow-beads` | `agentflow-beads-v0.1.0` | `nones-agentflow-beads-0.1.0.tgz` |

The GitHub release job downloads the exact artifact produced by `prepare` and re-verifies its package identity, commit, tag, asset name and SHA-256 before using it. It then attaches the correctly named `.tgz` and `release.json` to the release. The tarball is the same verified workspace package that npm publishes; there is no second registry, alternate scope or separate copy.

The command is idempotent. An existing release gets its assets replaced with `--clobber`. A new release is created at the verified commit with GitHub-generated notes. When a previous tag exists for the same package, it is passed as `--notes-start-tag` so generated notes stay scoped to that package rather than another workspace's release. If the tag already exists, it must point at the verified commit. Prerelease versions are created with `--prerelease`. Stable non-CLI packages use `--latest=false`; only a stable `@nones/agentflow` CLI release is marked repository Latest, so releasing an adapter or strategy cannot displace the CLI.

## npm Trusted Publisher

Core, OpenCode and Codex can be published independently. Release core before Beads and the three strategies that depend on it. Release the CLI after its dependencies are available.

The npm step uses GitHub OIDC. Configure the selected package's Trusted Publisher on npm for owner `nones-tools`, repository `agentflow`, and workflow `release.yml`. Enable the chosen npm action for that connection and use a GitHub-hosted runner. The OIDC step uses npm CLI for publication and provenance; no npm token or secret fallback is configured. Local development, package preparation, artifact verification and GitHub release automation use Bun. [npm Trusted Publisher setup](https://docs.npmjs.com/trusted-publishers/) · [Approval on npm](https://docs.npmjs.com/staged-publishing/#approve-a-staged-package)

If the package is new and npm does not expose its settings yet, an authorized maintainer can stage the verified first tarball and approve it with npm 2FA, then configure the Trusted Publisher for future versions. The `github_release` input can publish the GitHub assets before npm trust is configured. [npm staged publishing](https://docs.npmjs.com/staged-publishing/)

The target repository is `nones-tools/agentflow`. A local artifact verification does not exercise GitHub OIDC, create a tag or upload a release.
