{
  description = "SlopKit Stalker: the `stalker` CLI and the @slopkit/stalker Node and Bun Sensor";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      inherit (nixpkgs) lib;
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = f: lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (
        pkgs:
        let
          built = pkgs.callPackage ./nix/package.nix { };
        in
        {
          inherit (built) stalker;
          default = built.stalker;
        }
        # The eBPF Sensors on a cluster in a VM. Not a flake check: it needs KVM.
        // lib.optionalAttrs pkgs.stdenv.hostPlatform.isx86_64 {
          kubernetes-test = pkgs.callPackage ./nix/kubernetes-test.nix { };
        }
      );
    };
}
