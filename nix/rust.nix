# The Rust of ../rust-toolchain.toml for a package set, in place of the one that
# nixpkgs has, with the standard library for what that set builds. This file
# is used without the flake too, so rust-overlay comes by its revision.
pkgs:
let
  overlay = builtins.getFlake "github:oxalica/rust-overlay/a1f0647af3cee99ebb5588c72b326ec46437bd9f";
  rust = (overlay.lib.mkRustBin { } pkgs).fromRustupToolchainFile ../rust-toolchain.toml;
in
rust.override { targets = [ pkgs.stdenv.targetPlatform.rust.rustcTarget ]; }
