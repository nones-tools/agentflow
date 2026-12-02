# AgentFlow releases

Each Bun workspace owns its npm package version. Bump the target workspace's `package.json` when releasing it. Bun packs `workspace:^` dependencies as caret ranges based on their checked-out versions. The [package map](../README.md) lists the seven package names.

The workflows follow the separate verification and Trusted Publisher jobs in `nones-mcp`. [Reference verify run](https://github.com/nones-tools/nones-mcp/actions/runs/45843945510), [reference npm release](https://github.com/nones-tools/nones-mcp/actions/runs/45841542324).

## Verify locally

```sh
bun install --frozen-lockfile
bun run verify
bun run pack:check
bun run release:dry-run --package @nones/agentflow-core
```

`verify` checks formatting, types, imports, build, tests and package consumption. `pack:check` installs the tarballs in an isolated Bun project. `release:dry-run` selects one workspace and checks its release artifact locally. The commands do not publish to npm.

## Release one workspace

Run the `release.yml` workflow on `main` and choose `package` and `publish`. The `publish` input defaults to `false` for artifact verification. The job uploads `package.tgz` and `release.json` with the selected workspace's name, version, commit SHA and SHA-256. A publishing run also checks that the package's required dependency ranges are available on npm. Stable versions get the `latest` tag and prereleases get `next`.

For the first release, core and OpenCode can be prepared independently. Release core before Beads and the three strategies that depend on it. Release the CLI after its dependencies are available.

The npm step uses GitHub OIDC. Configure the selected package's Trusted Publisher on npm for owner `nones-tools`, repository `agentflow`, and workflow `release.yml`. Allow direct npm publishing for that connection and use a GitHub-hosted runner. The publishing job requires `NPM_TRUSTED_PUBLISHER_ENABLED=1` in GitHub Actions variables. The OIDC step uses npm CLI for publication and provenance. Local development and package preparation use Bun. [npm Trusted Publisher setup](https://docs.npmjs.com/trusted-publishers/)

If the package is new and npm does not expose its settings yet, an authorized maintainer can stage the verified first tarball and approve it with npm 2FA, then configure the Trusted Publisher for future versions. [npm staged publishing](https://docs.npmjs.com/staged-publishing/)

The target repository is `nones-tools/agentflow`. A local artifact verification does not exercise GitHub OIDC or upload a package.
