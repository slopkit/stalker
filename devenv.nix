{ pkgs, lib, ... }:
{
  languages.rust.enable = true;
  languages.javascript = {
    enable = true;
    package = lib.mkDefault pkgs.nodejs_24;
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
