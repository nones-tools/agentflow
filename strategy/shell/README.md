# `@nones/agentflow-strategy-shell`

Trusted local shell steps for AgentFlow. A plan selects a command by registered
handler name; the command's executable, arguments, environment and working
directory live in trusted daemon configuration, never in plan data.

## Install

```sh
bun add @nones/agentflow-strategy-shell
```

Bun 1.4.5 or newer is required.

## Register a command

```ts
import { defineConfig } from "@nones/agentflow";
import {
  createShellHandler,
  shellStrategy,
} from "@nones/agentflow-strategy-shell";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

export default defineConfig({
  strategies: [workflowStrategy, shellStrategy],
  handlers: [
    createShellHandler({
      name: "bun.version",
      argv: [process.execPath, "--version"],
    }),
  ],
});
```

`createShellHandler` accepts:

```ts
createShellHandler({
  name: "bun.version", // required trusted registry name
  argv: [process.execPath, "--version"], // required exact argv
  version: "1", // optional handler revision, default "1"
  cwd: "/path/to/project", // optional trusted working directory
  timeoutMs: 15_000, // optional positive timeout
  env: { CI: "1" }, // optional explicit environment overrides
  stdin: "ignore", // "ignore" (default) or "upstream"
});
```

The handler passes `argv` directly to `Bun.spawn` with no shell, globbing or
interpolation. Arguments such as `"a b"`, `"$(command)"` and `";"` reach the
child literally. A raw command string is rejected.

## Environment and working directory

Only a small platform allowlist is inherited from the daemon: `PATH`, `HOME`,
`USERPROFILE`, temporary-directory variables, locale and terminal variables and
Windows process variables. Provider tokens, cloud credentials and other
ambient secrets are not copied. Explicit `env` values from trusted
configuration are merged on top of that allowlist.

`cwd` is fixed in trusted configuration and resolved when the handler is
created. When it is omitted, the handler uses the daemon's working directory at
creation time. Plan-provided `cwd` values (`PlanHandlerStep.cwd` and
`PlanHandlerContext.cwd`) are metadata only; they never redirect the command.
A client cannot use a plan to change the execution directory.

## Output and failures

The handler keeps at most 16 KiB from each of stdout and stderr. Remaining bytes
are drained and discarded, and `stdoutTruncated` or `stderrTruncated` is set.
The final result is also kept below core's 64 KiB persisted-data limit; any
additional reduction sets the same flags.

A successful handler returns:

```ts
{
  status: "succeeded",
  data: {
    stdout: string,
    stderr: string,
    exitCode: 0,
    signal: null,
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    durationMs: 42,
  },
}
```

A nonzero exit, signal termination, timeout or spawn error returns
`status: "failed"` with a reason and the same data shape. `timeoutMs` kills the
child; a child that ignores termination is escalated to `SIGKILL` after a short
grace period. Run cancellation uses the same cleanup, closes stdout/stderr
pipes and rejects with `"shell command cancelled"` so the engine records the
step as cancelled.

## Feed upstream data to stdin

Set `stdin: "upstream"` to write the handler's `PlanHandlerContext.upstream`
map to the child as compact JSON plus a trailing newline. Keys are step
references in `waveId/stepId` form. Upstream values stay data: they are never
interpolated into `argv`.

```ts
createShellHandler({
  name: "report.check",
  argv: [process.execPath, "scripts/check-report.ts"],
  stdin: "upstream",
});
```

The serialized JSON is capped at 64 KiB. A larger map fails the step before the
child starts.

## Use `shellStep` in a workflow

```ts
import { shellStep } from "@nones/agentflow-strategy-shell";
import { workflowStrategy } from "@nones/agentflow-strategy-workflow";

const plan = {
  waves: [{ id: "probe", agents: [] }],
  scripts: [
    shellStep({
      id: "version",
      waveId: "probe",
      handler: "bun.version",
    }),
  ],
};

// flow.start({ strategy: workflowStrategy, input: plan })
```

`shellStep` returns a `PlanHandlerStep` with `kind: "script"`. It accepts the
existing step fields `handlerVersion`, `dependsOn`, `description` and `cwd`
(the last is plan metadata only). It rejects unknown keys, raw `command`/`argv`
fields and any kind other than `"script"`.

## Use `shellStrategy` for one command

```ts
import { shellStrategy } from "@nones/agentflow-strategy-shell";

const run = await flow.start({
  strategy: "shell",
  input: { handler: "bun.version" },
});
```

The input is `{ handler, id?, handlerVersion?, description? }`. Compilation
produces one sealed plan:

```ts
{
  waves: [{ id: "wave-1", agents: [] }],
  scripts: [{ id: "shell", kind: "script", waveId: "wave-1", handler: "bun.version" }],
  sealed: true,
}
```

Only a registered handler name is accepted. There is no arbitrary `exec`,
`eval`, command string or executable plan payload.

## Documentation

- [Dynamic workflows](https://github.com/nones-tools/agentflow/blob/main/docs/dynamic-workflows.md)
- [Core contracts](https://github.com/nones-tools/agentflow/blob/main/docs/contracts.md)
- [Repository README](https://github.com/nones-tools/agentflow/blob/main/README.md)
- [Issues](https://github.com/nones-tools/agentflow/issues)

## License

MIT. See [LICENSE](https://github.com/nones-tools/agentflow/blob/main/LICENSE).
