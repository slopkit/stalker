# ADR: The `stalker` binary runs a Rust CLI; the Node script stays the npm `bin`

**Status:** Accepted  
**Date:** 2026-12-30  
**Deciders:** SlopKit maintainers  

## Context

[The CLI decision of 2026-12-05](./2026-12-05-stalker-cli-adr.md) made the CLI a Node script and packed a Node next to it, so that the binary from stalker.slopkit.dev could run it. That Node ran nothing but the 144 lines of `bin/stalker.cjs`: the Sensor loads in the product's own `node` or `bun`. It was most of the download. At commit 330eade the artifact was 62,695,704 bytes, of which 52,589,992 were Node and the 28 store paths it needs (ICU, glibc, OpenSSL and others) and 3,570,496 the Sensor with its `node_modules`. Release 0.3.0 was 58,200,443 bytes; the move to Node 26 after it added the other 4.5 MB.

That decision rejected a Rust CLI as "same files to ship, plus a build". The files are not the same: a static executable needs no Node.

## Decision

- `packages/cli` is the CLI as a Rust program. `nix/package.nix` builds it as a static musl executable and installs it as `bin/stalker`, next to the same `lib/node_modules/@slopkit/stalker` as before. The package has no wrapper and refers to no other store path, and the build fails if it ever does (`allowedReferences`).
- `packages/node/bin/stalker.cjs` stays, unchanged in what it does, as the `bin` of the npm package. Both CLIs do the same, case for case: arguments, help and version text, exit codes, the environment of the command, signals, the `analytics` command, the telemetry event and its opt-outs. `packages/node/test/cli-parity.test.cjs` runs every case in both and compares; CI runs it against the Nix package.
- The Rust CLI finds the Sensor from its own location: `<prefix>/bin/stalker` uses `<prefix>/lib/node_modules/@slopkit/stalker/register.mjs`, with symlinks resolved.
- The cram app is `relocatable`: the launcher starts `bin/stalker` from where the store path really is, with no bwrap and no proot. The product that `stalker run` starts is therefore not inside a mount namespace or under a ptrace tracer, and `NODE_OPTIONS` names a path that exists outside any sandbox.
- Telemetry comes from the `slopkit-analytics` crate (feature `cli`), the Rust twin of the vendored `slopkit-analytics-cli.cjs`. It is the only HTTP and TLS code in the executable: reqwest 0.13 with rustls on ring.
- `STALKER_OWN_NODE_DIR` is gone from both CLIs. It named the bundled Node's directory so that `stalker run` could take it off the command's `PATH`; no package bundles a Node any more.
- The release profile is fat LTO with one codegen unit, `opt-level` 3 and unwinding panics.

## Why these choices

- **Rust, with the Node script kept.** The artifact is 11,377,135 bytes instead of 62,695,704, and `stalker` starts no Node of its own any more. The price is a second implementation of about 230 lines. The parity test is what keeps the two from drifting, and it fails on each of nine deliberate faults put into the Rust CLI (wrong help text, an option replaced instead of appended, a signal not forwarded, a wrong exit code, and so on).
- **Not the Rust CLI for npm too.** npm users have Node by definition, and a script needs no build per platform.
- **Static musl.** A static executable is what cram needs to run it in place, and it removes glibc (8.2 MB packed) from the artifact.
- **Unwinding panics.** The analytics crate sends on a thread of its own and joins it, and tokio catches panics in its tasks, so a fault in sending telemetry cannot change the exit code of the command. (The first-run notice and the output of `stalker analytics` are printed on the main thread: into a closed pipe they end `stalker` with 101.) With `panic = "abort"` the executable is 258,048 bytes smaller and such a fault ends `stalker run` with 134.
- **`relocatable`.** Under proot, which cram falls back to where user namespaces are unavailable, the product ran with a tracer attached to every process.

## Alternatives considered

- **Keep Node and build it without ICU.** ICU is 11.8 MB of the 62.7, and every Node update moves the size again. **Rejected.**
- **`bun build --compile` of the script.** Still a JavaScript runtime in every download, for a script that sets two variables. **Rejected.**
- **A shell script as `bin/stalker`.** No Node needed, but no telemetry within its one-second budget without `curl`, and signal forwarding and exit codes differ between shells. **Rejected.**
- **Share the help text and the cases through a generated file.** The npm package would need a build step. The parity test compares the output instead. **Rejected.**

## Consequences

- A change to the CLI is made twice, in `packages/cli/src/main.rs` and in `packages/node/bin/stalker.cjs`, and the parity test gets the new case.
- `packages/cli/Cargo.toml` and `packages/cli/Cargo.lock` carry the release version and are in `version_files`. `nix/package.nix` holds the source hash of the `slopkit-analytics` git dependency: it changes when that `tag` does.
- With `relocatable`, the Sensor's path is under the user's data directory (`~/.local/share/cram/store/...`) on a host without Nix, where it used to be `/nix/store/...` inside the sandbox. Node gets it as a file URL, so any home directory works. Bun takes only a path and splits `BUN_OPTIONS` on whitespace. For a path with whitespace, both CLIs give Bun a link to the Sensor in `$TMPDIR/stalker-<uid>` (or `/tmp`), a directory only that user can write to. The link stays after `stalker` ends; a cleaner of `/tmp` can remove it, and the next `stalker run` makes it again. Bun also cuts the path at a `?`, and follows the link before it does: a Bun service does not start from a home directory with a `?` in its name.
- The two CLIs differ in five edge cases. On a host without CA certificates (`node:26-slim`, for example) the Rust CLI sends no telemetry, because it uses the system's certificates; Node brings its own. A command that exists but cannot be started exits 126 in both, with the operating system's message in each runtime's wording (the parity test leaves that wording out). `stalker run -- ''` reports "not found" (127) from Rust and a stack trace (1) from Node. The Rust CLI passes arguments and environment variables to the command as bytes; Node decodes them as UTF-8 first. Help written to a full disk ends Node with a stack trace (1) and Rust with 0.
- The artifact is still above 10 MB because of what is not the CLI: the cram launcher (4.4 MB), the two sandbox mechanisms a relocatable app never uses (2.1 MB), and the Sensor with its `node_modules` (3.6 MB).
