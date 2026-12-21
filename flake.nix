{
  description = "Herdr plugin consuming Freebuff lifecycle events, plus NixOS module";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      packages = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          freebuff-lifecycle = pkgs.callPackage ./nix/freebuff-lifecycle.nix { };
        in
        {
          inherit freebuff-lifecycle;
          herdr-plugin = pkgs.callPackage ./nix/plugin.nix {
            freebuffLifecycle = freebuff-lifecycle;
          };
          default = self.packages.${system}.herdr-plugin;
        });

      nixosModules.default = import ./nix/module.nix { inherit self; };
    };
}
