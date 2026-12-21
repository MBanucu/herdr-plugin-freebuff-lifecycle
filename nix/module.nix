# NixOS module: declarative herdr-freebuff lifecycle plugin.
#
#   imports = [ inputs.herdr-freebuff-lifecycle.nixosModules.default ];
#   programs.herdr-freebuff-lifecycle = {
#     enable = true;
#     user = "michi";
#   };
#
# Herdr has no declarative plugin configuration; registration is
# per-user runtime state. The module therefore installs the plugin and
# the nix-packaged lifecycle Freebuff from the store and registers the
# plugin with `herdr plugin link <store path>` from a systemd user
# oneshot at login (link works without a running server). Setting
# enable = false (while still importing the module) unlinks it instead.
# Removing the import entirely leaves the last registration in place;
# run `herdr plugin unlink mbanucu.freebuff-lifecycle` once by hand then.
{ self }:
{ config, lib, pkgs, ... }:

let
  cfg = config.programs.herdr-freebuff-lifecycle;
  system = pkgs.stdenv.hostPlatform.system;
  plugin = self.packages.${system}.herdr-plugin;
  freebuffLifecycle = self.packages.${system}.freebuff-lifecycle;
in
{
  options.programs.herdr-freebuff-lifecycle = {
    enable = lib.mkEnableOption "the herdr Freebuff lifecycle plugin and nix-packaged lifecycle Freebuff";

    user = lib.mkOption {
      type = lib.types.str;
      description = ''
        User whose herdr plugin registry the module manages. The
        registration service only runs in this user's session.
      '';
    };

    herdrBin = lib.mkOption {
      type = lib.types.str;
      default = "/run/current-system/sw/bin/herdr";
      description = "Path to the herdr binary used for plugin registration.";
    };
  };

  config = lib.mkMerge [
    (lib.mkIf cfg.enable {
      environment.systemPackages = [ plugin freebuffLifecycle ];

      systemd.user.services.herdr-freebuff-lifecycle-link = {
        description = "Register the Freebuff lifecycle plugin with herdr";
        wantedBy = [ "default.target" ];
        unitConfig.ConditionUser = cfg.user;
        serviceConfig = {
          Type = "oneshot";
          RemainAfterExit = true;
          # Idempotent: relinking the same or a newer store path just
          # updates the registration.
          ExecStart = "${cfg.herdrBin} plugin link ${plugin}";
        };
      };
    })

    (lib.mkIf (!cfg.enable) {
      systemd.user.services.herdr-freebuff-lifecycle-unlink = {
        description = "Unregister the Freebuff lifecycle plugin from herdr";
        wantedBy = [ "default.target" ];
        unitConfig.ConditionUser = cfg.user;
        serviceConfig = {
          Type = "oneshot";
          RemainAfterExit = true;
          # Tolerate "not registered" so disabling is always clean.
          ExecStart = "-${cfg.herdrBin} plugin unlink mbanucu.freebuff-lifecycle";
        };
      };
    })
  ];
}
