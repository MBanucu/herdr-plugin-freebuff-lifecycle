# Freebuff lifecycle variant (@mbanucu/freebuff-lifecycle) packaged the
# NixOS way: the release binary is glibc-dynamic and cannot exec on
# NixOS directly, so the wrapper invokes the nixpkgs glibc loader
# explicitly (same approach as MBanucu/freebuff's nix/package.nix).
# Bump version + hashes together with the plugin's FREEBUFF_VERSION pin
# in actions.mjs; hashes come from the release's SHA256SUMS.txt.
{ lib
, stdenv
, fetchurl
, writeShellScriptBin
, ripgrep
, glibc
}:

let
  version = "0.2.39-lifecycle.5";
  sources = {
    x86_64-linux = {
      asset = "freebuff-linux-x64.tar.gz";
      sha256 = "6401aee8b173ab720934b73bd5a65bcd394e2496f108f4c91864a4190d55670b";
      loader = "ld-linux-x86-64.so.2";
    };
    aarch64-linux = {
      asset = "freebuff-linux-arm64.tar.gz";
      sha256 = "349898b74a50368a5e682add9f331197e6d0e7561ad9b158dbe2d12db320217a";
      loader = "ld-linux-aarch64.so.1";
    };
    aarch64-darwin = {
      asset = "freebuff-darwin-arm64.tar.gz";
      sha256 = "24e3f2b4230e5452e86c3f4dd95c4333e58c2864bb735c8ff3a399a23733a633";
      loader = null;
    };
  };
  source = sources.${stdenv.hostPlatform.system}
    or (throw "freebuff-lifecycle: unsupported system ${stdenv.hostPlatform.system}");

  binary = stdenv.mkDerivation {
    pname = "freebuff-lifecycle-binary";
    inherit version;
    src = fetchurl {
      url = "https://github.com/MBanucu/freebuff/releases/download/v${version}/${source.asset}";
      inherit (source) sha256;
    };
    unpackPhase = ''
      runHook preUnpack
      mkdir source && tar xzf $src -C source
      runHook postUnpack
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p $out/libexec/freebuff-lifecycle
      cp source/freebuff source/tree-sitter.wasm $out/libexec/freebuff-lifecycle/
      chmod +x $out/libexec/freebuff-lifecycle/freebuff
      runHook postInstall
    '';
    # Do NOT patchelf/strip: the Bun standalone payload appended to the
    # ELF breaks under patchelf. The wrapper invokes the loader instead.
    dontStrip = true;
    dontPatchELF = true;
  };
in
writeShellScriptBin "freebuff-lifecycle" ''
  # Store is read-only: embedded ripgrep cannot self-extract next to the
  # binary, so point the CLI at nixpkgs ripgrep.
  export CODEBUFF_RG_PATH="''${CODEBUFF_RG_PATH:-${lib.getExe ripgrep}}"
  export FREEBUFF_BINARY_PATH="${binary}/libexec/freebuff-lifecycle/freebuff"
  ${lib.optionalString (source.loader != null) ''
    export FREEBUFF_LOADER_PATH="${glibc}/lib/${source.loader}"
    export FREEBUFF_LIBRARY_PATH="${glibc}/lib"
    exec -a freebuff "${glibc}/lib/${source.loader}" --library-path "${glibc}/lib" \
      "${binary}/libexec/freebuff-lifecycle/freebuff" "$@"
  ''}
  ${lib.optionalString (source.loader == null) ''
    exec -a freebuff "${binary}/libexec/freebuff-lifecycle/freebuff" "$@"
  ''}
'' // {
  meta = {
    description = "Freebuff lifecycle variant: consumer-neutral lifecycle events over a Unix socket";
    homepage = "https://github.com/MBanucu/herdr-plugin-freebuff-lifecycle";
    license = lib.licenses.mit;
    mainProgram = "freebuff-lifecycle";
    platforms = builtins.attrNames sources;
  };
}
