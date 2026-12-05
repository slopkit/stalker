# The `stalker` CLI, with the @slopkit/stalker Sensor it attaches. `callPackage`-able
# on its own, so other repos (a Rig `stalker` layer) can build it from a checkout of
# this one without evaluating its flake.
#
# Laid out as
#   $out/bin/stalker                                  the CLI (a Node script, run by the bundled Node)
#   $out/lib/node_modules/@slopkit/stalker            the Sensor, with its production dependencies
# `stalker run` puts that package's preload on the user's own `node` or `bun`: the
# bundled Node (the slim build, without npm) runs only the CLI, so the product keeps
# its own runtime.
{ lib, buildNpmPackage, jq, makeBinaryWrapper, nodejs_24, nodejs-slim_24 }:
let
  root = ../.;
in
{
  stalker = buildNpmPackage {
    pname = "stalker";
    version = "0.2.0";
    # Only the npm workspace: the Rust Sensor, eBPF deploy files, docs and examples are not inputs.
    src = lib.fileset.toSource {
      inherit root;
      fileset = lib.fileset.unions [
        (root + "/package.json")
        (root + "/package-lock.json")
        (root + "/packages/node")
      ];
    };
    nodejs = nodejs_24;
    npmDepsHash = "sha256-CeJr8wKe2YrX/IlhLC0P7hLrnzUWJrA9oj4He8Lwjd4=";
    # `npmDepsHash` covers package-lock.json, and that file states the workspace's own
    # version, which `cram bump` rewrites. Take the project versions out of the lockfile the
    # build sees (the dependency fetch runs the same step), so a release does not change the hash.
    postPatch = ''
      ${lib.getExe jq} 'del(.version) | .packages |= with_entries(if (.key | test("(^|/)node_modules/")) then . else .value |= del(.version) end)' package-lock.json > package-lock.json.new
      mv package-lock.json.new package-lock.json
    '';
    dontNpmBuild = true;
    # The CLI runs through the wrapper below; a patched shebang would pull the full Node (with npm) into the closure.
    dontPatchShebangs = true;
    nativeBuildInputs = [ makeBinaryWrapper ];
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
      # The build patched the shebangs of the dependencies' scripts to the full Node; undo it so the closure keeps only the slim one.
      grep -rlI '^#!${nodejs_24}/bin/node' node_modules | xargs -r sed -i '1s|^#!.*|#!/usr/bin/env node|'
      cp -r node_modules "$dest/"
      # No PATH prefix: `stalker run` finds the product's node and bun on the user's PATH, and
      # drops the bundled Node's directory from it (cram adds every closure `bin` to PATH).
      makeBinaryWrapper ${nodejs-slim_24}/bin/node $out/bin/stalker \
        --add-flags "$dest/bin/stalker.cjs" \
        --set STALKER_OWN_NODE_DIR ${nodejs-slim_24}/bin
      runHook postInstall
    '';
    meta = {
      description = "Run a Node or Bun service with the Stalker Sensor attached, without installing it into the product";
      mainProgram = "stalker";
    };
  };
}
