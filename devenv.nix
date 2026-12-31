{ pkgs, lib, ... }:
{
  languages.rust = {
    enable = true;
    toolchainFile = ./rust-toolchain.toml;
  };
  languages.javascript = {
    enable = true;
    package = lib.mkDefault pkgs.nodejs_26;
    bun.enable = true;
  };

  packages = with pkgs; [
    curl
    git
    jq
    # llvm-profdata and llvm-cov for the Rust Sensor (S3); must match rustc's LLVM.
    llvmPackages_latest.llvm
  ];

  enterShell = ''
    echo "slopkit/stalker dev shell"
  '';
}
