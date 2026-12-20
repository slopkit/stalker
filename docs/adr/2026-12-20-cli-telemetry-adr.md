# ADR: The `stalker` CLI sends anonymous command telemetry; the Sensor never does

**Status:** Accepted  
**Date:** 2026-12-20  
**Deciders:** SlopKit maintainers  

## Context

Every public SlopKit CLI reports the same basic usage to SlopKit Analytics: one `cli.command.completed` event per command (product, command path, exit code, duration, version, OS, architecture, CI) and the `stalker.cli.command_count` and `stalker.cli.duration_ms` metrics, with a first-run notice and an opt-out. The shared implementation is `@slopkit/analytics/cli`, which is not on npmjs.org yet, and `@slopkit/stalker` is installed from npm without a build step.

## Decision

- `bin/stalker.cjs` wraps every command in `createCliTelemetry({ product: 'stalker', ... }).run(...)`. The command path is `run` or `analytics`, from a fixed list; for `run` only the word `run` is looked at, so the child command and its flags are never read or sent.
- `stalker analytics [on|off]` shows or sets the saved choice. `DO_NOT_TRACK=1` and `SLOPKIT_ANALYTICS=off` also turn it off.
- `@slopkit/analytics/cli` is vendored as `packages/node/src/vendor/slopkit-analytics-cli.cjs`: the SDK's `cli.ts` and the modules it imports, transpiled to one CommonJS file by `bun build`, with the source commit in its header. The package keeps no new runtime dependency.
- Only the CLI loads it. `register.cjs`, `register.mjs` and `src/start.cjs` run inside the user's service and send nothing but the spans and logs bound for the configured rat endpoint.
- `stalker run` resolves to the child's exit code instead of calling `process.exit` itself, so the event is sent (within a 1 s budget) before stalker exits with that code.
- `npm test` and CI set `DO_NOT_TRACK=1`.

## Alternatives considered

- **Depend on `@slopkit/analytics` from npm.** It is not published there. **Rejected for now;** replace the vendored file once it is.
- **Telemetry in the Sensor too.** It runs inside users' products, often in production. **Rejected.**
