# The herdr plugin as a store path: manifest + scripts with node and the
# nix-packaged lifecycle Freebuff wired in, so neither PATH nor npm
# matter at runtime. Register with: herdr plugin link <this path>
{ lib
, stdenvNoCC
, nodejs
, freebuffLifecycle
}:

stdenvNoCC.mkDerivation {
  pname = "herdr-plugin-freebuff-lifecycle";
  version = "0.2.0";
  src = ../.;

  dontBuild = true;

  installPhase = ''
    runHook preInstall
    mkdir -p $out
    cp herdr-plugin.toml consumer.mjs actions.mjs $out/

    # Manifest commands run with the plugin directory as cwd. Point them
    # at wrapper scripts that exec the store node and default
    # FREEBUFF_LIFECYCLE_BIN to the nix-packaged binary (the launch
    # action then skips npm entirely). An explicitly set
    # FREEBUFF_LIFECYCLE_BIN still wins.
    cat > $out/run-consumer.sh <<EOF
    #!/bin/sh
    export FREEBUFF_LIFECYCLE_BIN="\''${FREEBUFF_LIFECYCLE_BIN:-${lib.getExe freebuffLifecycle}}"
    export FREEBUFF_LIFECYCLE_RECOVERY_DIR="\''${FREEBUFF_LIFECYCLE_RECOVERY_DIR:-\''${XDG_STATE_HOME:-\$HOME/.local/state}/herdr/plugins/mbanucu.freebuff-lifecycle/recovery}"
    exec ${lib.getExe nodejs} "\$(dirname "\$0")/consumer.mjs" "\$@"
    EOF
    cat > $out/run-actions.sh <<EOF
    #!/bin/sh
    export FREEBUFF_LIFECYCLE_BIN="\''${FREEBUFF_LIFECYCLE_BIN:-${lib.getExe freebuffLifecycle}}"
    export FREEBUFF_LIFECYCLE_RECOVERY_DIR="\''${FREEBUFF_LIFECYCLE_RECOVERY_DIR:-\''${XDG_STATE_HOME:-\$HOME/.local/state}/herdr/plugins/mbanucu.freebuff-lifecycle/recovery}"
    exec ${lib.getExe nodejs} "\$(dirname "\$0")/actions.mjs" "\$@"
    EOF
    chmod +x $out/run-consumer.sh $out/run-actions.sh

    # Plain `freebuff` command for the system profile: runs the lifecycle
    # binary in the current pane, ensuring the consumer and wiring socket
    # + pane identity when inside herdr, plain passthrough outside. The
    # binary is referenced by store path, so no recursion through PATH.
    mkdir -p $out/bin
    cat > $out/bin/freebuff <<EOF
    #!/bin/sh
    export FREEBUFF_LIFECYCLE_BIN="\''${FREEBUFF_LIFECYCLE_BIN:-${lib.getExe freebuffLifecycle}}"
    exec ${lib.getExe nodejs} "$out/actions.mjs" exec -- "\$@"
    EOF
    chmod +x $out/bin/freebuff

    substituteInPlace $out/herdr-plugin.toml \
      --replace-fail 'command = ["node", "consumer.mjs"]' 'command = ["./run-consumer.sh"]' \
      --replace-fail 'command = ["node", "actions.mjs", "install"]' 'command = ["./run-actions.sh", "install"]' \
      --replace-fail 'command = ["node", "actions.mjs", "launch"]' 'command = ["./run-actions.sh", "launch"]'
    runHook postInstall
  '';

  meta = {
    description = "Herdr plugin consuming Freebuff lifecycle events";
    homepage = "https://github.com/MBanucu/herdr-plugin-freebuff-lifecycle";
    license = lib.licenses.mit;
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
