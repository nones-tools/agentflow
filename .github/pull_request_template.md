## Summary

<!-- What changes, and why? Link the related issue or proposal if one exists. -->

## Type of change

- [ ] Provider adapter
- [ ] Strategy
- [ ] Server module
- [ ] Core, CLI or shared contract
- [ ] Documentation or skill only
- [ ] Other:

## Affected workspaces

<!-- Package names and current versions. Say explicitly if no version bump is included. -->

## Verification

<!-- List the commands you ran and their results. -->

```sh
bun run verify
```

<!-- If a check was skipped or unavailable, say which and why. -->

## Public API, docs and skills

- [ ] Exports, types and runtime behavior are updated together.
- [ ] `README.md`, `SPEC.md`, `docs/` and the package README are updated where affected.
- [ ] Examples use the current public entry point.
- [ ] Every affected `skills/` entry and example was re-read against the real API.
- [ ] The packed-consumer smoke test ran for export, dependency, example or release-tooling changes.
- [ ] This change has no public API impact.

## Test inputs

- [ ] Tests and fixtures are offline and deterministic, using synthetic IDs, messages and local mocks.
- [ ] No credentials, tokens, cookies, private paths or personal data are included.
- [ ] No state directory, socket, logs, `.tmp/` output, tarball, `node_modules`, real `.beads` database or personal board linkage is included.

## Release notes

<!-- One or two lines for the affected package. State whether a maintainer version bump or release is needed; do not claim an unpublished version is available. -->

## Checklist

- [ ] The pull request is scoped to one concern.
- [ ] `.github/workflows/verify.yml` and `.github/workflows/release.yml` are unchanged, or a workflow change is proposed separately.
- [ ] I did not publish, tag or push to another repository from this checkout.
- [ ] I removed secrets and private data from the diff, logs and screenshots.
