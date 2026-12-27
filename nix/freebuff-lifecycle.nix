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
  version = "0.2.39-lifecycle.14";
  sources = {
    x86_64-linux = {
      asset = "freebuff-linux-x64.tar.gz";
      sha256 = "24b53a3563cf6cfd936959af178df90e0a39a9244b5c3272c0ce6a19d39c09e6";
      loader = "ld-linux-x86-64.so.2";
    };
    aarch64-linux = {
      asset = "freebuff-linux-arm64.tar.gz";
      sha256 = "d82b994eb74ea858ec7bbdb954bee381d66792c7fb1ab8582a652e5435931333";
      loader = "ld-linux-aarch64.so.1";
    };
    aarch64-darwin = {
      asset = "freebuff-darwin-arm64.tar.gz";
      sha256 = "1c1ee814bf65b8459f9ca10bda4d8e2e050cc38eaa3e93bd7ddceacccbd4154b";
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
