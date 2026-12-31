# The `stalker` CLI, with the @slopkit/stalker Sensor it attaches. `callPackage`-able
# on its own, so other repos (a Rig `stalker` layer) can build it from a checkout of
# this one without evaluating its flake.
#
# Laid out as
#   $out/bin/stalker                                  the CLI (packages/cli, a static Rust binary)
#   $out/lib/node_modules/@slopkit/stalker            the Sensor, with its production dependencies
# `stalker run` puts that package's preload on the user's own `node` or `bun`. The CLI finds
# the Sensor from where it is itself, and the output refers to no other store path: no Node,
# glibc or ICU ships with it.
{
  lib,
  buildNpmPackage,
  jq,
  nodejs_26,
  pkgsStatic,
}:
let
  rust = import ./rust.nix pkgsStatic.buildPackages;
  rustPlatform = pkgsStatic.makeRustPlatform {
    cargo = rust;
    rustc = rust;
  };
  root = ../.;
  version = "0.3.0";
  # The CLI as a static musl executable. It starts with no loader and no library from the
  # store, which is what lets cram run it in place (`relocatable` in cram.toml).
  cli = rustPlatform.buildRustPackage {
    pname = "stalker-cli";
    inherit version;
    src = lib.fileset.toSource {
      root = root + "/packages/cli";
      fileset = lib.fileset.unions [
        (root + "/packages/cli/Cargo.toml")
        (root + "/packages/cli/Cargo.lock")
        (root + "/packages/cli/src")
      ];
    };
    cargoLock = {
      lockFile = root + "/packages/cli/Cargo.lock";
      # Git dependencies need their source hash.
      outputHashes."slopkit-analytics-0.3.1" = "sha256-4BQd4jjBqKrv/FbV+tPV1hdH/SANthUTe1yLYdNQ9+k=";
    };
    # Its tests are packages/node/test/cli-parity.test.cjs: they need Node and the Sensor.
    doCheck = false;
    # nixpkgs turns off the `strip` of the Cargo profile and then strips debug info only,
    # which leaves the symbol table: 584,304 of 3,646,416 B.
    stripAllList = [ "bin" ];
  };
in
{
  stalker = buildNpmPackage {
    pname = "stalker";
    inherit version;
    # Only the npm workspace: the Rust Sensor, eBPF deploy files, docs and examples are not inputs.
    src = lib.fileset.toSource {
      inherit root;
      fileset = lib.fileset.unions [
        (root + "/package.json")
        (root + "/package-lock.json")
        (root + "/packages/node")
      ];
    };
    nodejs = nodejs_26;
    npmDepsHash = "sha256-Ha66Y0YPdv4PN8uNy7+Nt9JwjNiy1T7UtTTIK2mIVwE=";
    # `npmDepsHash` covers package-lock.json, and that file states the workspace's own
    # version, which `cram bump` rewrites. Take the project versions out of the lockfile the
    # build sees (the dependency fetch runs the same step), so a release does not change the hash.
    postPatch = ''
      ${lib.getExe jq} 'del(.version) | .packages |= with_entries(if (.key | test("(^|/)node_modules/")) then . else .value |= del(.version) end)' package-lock.json > package-lock.json.new
      mv package-lock.json.new package-lock.json
    '';
    dontNpmBuild = true;
    # A patched shebang would make Node (with npm) a runtime dependency of the output.
    dontPatchShebangs = true;
    # The cram artifact carries every store path the output refers to. With a bundled Node
    # that was 29 of them and 52.6 MB of the download, so a new one fails the build here.
    allowedReferences = [ "out" ];
    # `npm ci` at the workspace root installs every workspace, so node_modules holds a link
    # to packages/node. The package is copied in by hand with only the production dependencies.
    installPhase = ''
      runHook preInstall
      npm prune --omit=dev --offline
      dest=$out/lib/node_modules/@slopkit/stalker
      mkdir -p "$dest" $out/bin
      cp -r packages/node/bin packages/node/src packages/node/register.cjs packages/node/register.mjs packages/node/package.json "$dest"/
      rm node_modules/@slopkit/stalker
      rmdir --ignore-fail-on-non-empty node_modules/@slopkit
      rm -rf node_modules/.bin
      # The build patched the shebangs of the dependencies' scripts to the Node it ran on; undo it.
      grep -rlI '^#!${nodejs_26}/bin/node' node_modules | xargs -r sed -i '1s|^#!.*|#!/usr/bin/env node|'
      cp -r node_modules "$dest/"
      cp ${cli}/bin/stalker $out/bin/stalker
      runHook postInstall
    '';
    meta = {
      description = "Run a Node or Bun service with the Stalker Sensor attached, without installing it into the product";
      mainProgram = "stalker";
    };
  };
}
