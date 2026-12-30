# ADR: The `stalker` CLI is a Node script in `@slopkit/stalker`, shipped through cram

**Status:** Accepted; the packaging (a bundled Node, the wrapper, `STALKER_OWN_NODE_DIR`) is superseded by [the Rust CLI decision of 2026-12-30](./2026-12-30-rust-cli-in-the-binary-adr.md)  
**Date:** 2026-12-05  
**Deciders:** SlopKit maintainers  

## Context

Stalker had no binary, so it had no cram update channel like Hunt, Decoy and Jetlag, and a Node or Bun product had to add `@slopkit/stalker` to its `package.json` (and point the `@slopkit` scope at the project's npm registry) before the Sensor could load. A binary is worth shipping only if it removes that step: `stalker run -- node server.cjs` runs a service with the Sensor attached and nothing installed into the product.

The Sensor is a preload that runs inside the product's own `node` or `bun`. The OpenTelemetry packages it needs must be on disk next to it, so any package of the CLI carries the Sensor's `node_modules` whatever language the CLI is written in.

## Decision

- The CLI is `packages/node/bin/stalker.cjs`, plain CommonJS with no dependencies, and part of the `@slopkit/stalker` package (`bin` in its `package.json`). A product that does add the npm package gets the same command.
- `stalker run [--] <command> [args...]` starts the command with the Sensor's `register.mjs` added to `NODE_OPTIONS` as `--import=<path>` and to `BUN_OPTIONS` as `--preload=<path>`, after any options already set. Every other variable, `STALKER_*` included, passes through unchanged. It forwards SIGINT, SIGTERM and SIGHUP, exits with the child's code, with 128 plus the signal number when a signal killed it, and with 127 when the command is not found.
- `stalker --version` prints `stalker <version>` (the package version) and `stalker --help` the usage.
- Nix builds it as `.#stalker` (`nix/package.nix`): `buildNpmPackage` over the npm workspace, installed as `lib/node_modules/@slopkit/stalker` with production dependencies only, and a binary wrapper that runs `bin/stalker.cjs` with the slim Node (no npm, no corepack). The cram release packs that output into one binary and serves it on `stalker.slopkit.dev`.
- The wrapper sets `STALKER_OWN_NODE_DIR` to the bundled Node's `bin` directory. cram puts every closure `bin` directory at the front of `PATH`, so `stalker run` removes that one directory from the child's `PATH` and does not pass the variable on. The product keeps the `node` and `bun` it already has.

## Why these choices

- **Node script, not a Rust or Go binary.** The only thing the CLI does is set two environment variables and spawn a process, and it must find the preload's files in the same package as the Sensor. A second toolchain would add a build for nothing, and a Node script is also the npm `bin`. The cost is that the artifact carries Node (about 250 MB unpacked, 58 MB packed).
- **`--import` of `register.mjs`, not `--require` of `register.cjs`, for Node.** `register.mjs` registers the ES module loader hook and then starts the Sensor, so one flag covers CommonJS and ES module products. `--require` would leave ES modules uninstrumented, and a command cannot say which kind the product is. A test runs the CJS and ESM examples through `stalker run` and checks the spans.
- **`--preload=<path>` with an equals sign for Bun.** `bun run` rejects `BUN_OPTIONS=--preload <path>` (and `bun --preload <path> run`) with its usage text, and accepts `--preload=<path>`. Verified with Bun 1.4.4; older Bun versions were not tried. The path must not contain spaces, because Bun splits `BUN_OPTIONS` on whitespace.
- **Both variables, for any command.** `stalker run -- npm start` or `-- sh -c ...` reach the real `node` or `bun` through the environment, which flags on the command cannot do. The cost is that every Node or Bun process the command starts gets the Sensor, `npm` itself included.

## Alternatives considered

- **Rust CLI, or `bun build --compile`.** Same files to ship, plus a build. **Rejected.**
- **`--require` for Node.** Matches the existing docs but misses ES modules. **Rejected.**
- **Keep Stalker npm-only.** No update channel, `npm install` step in every product. **Rejected.**
- **Pass `--import` as a command argument for `node` and `--preload` for `bun`.** Needs to know which runtime the command starts. **Rejected.**

## Consequences

- Release 0.2.0 has three channels: the `stalker` binary (`curl -fsSL https://stalker.slopkit.dev/install.sh | sh`, `stalker update`), the npm package for products that want it in `package.json`, and the Rust crate as a git tag dependency. One tag, equal in `cram.toml`, `nix/package.nix`, `packages/node/package.json` and `packages/rust/Cargo.toml`, releases all of them.
- The Sensor still needs Node 22.12 or newer, or Bun, on the user's machine. The CLI does not install a runtime.
- `nix/package.nix` has an `npmDepsHash`: it changes whenever `package-lock.json` does.
