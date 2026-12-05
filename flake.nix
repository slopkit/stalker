{
  description = "SlopKit Stalker: the `stalker` CLI and the @slopkit/stalker Node and Bun Sensor";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs:
        let built = pkgs.callPackage ./nix/package.nix { }; in
        { inherit (built) stalker; default = built.stalker; });
    };
}
