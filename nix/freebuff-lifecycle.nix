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
  version = "0.2.39-lifecycle.17";
  sources = {
    x86_64-linux = {
      asset = "freebuff-linux-x64.tar.gz";
      sha256 = "e39710b71c85d97e98f166a58a20e937a5ccc99125ec19ea3a37d8e2f1f59bde";
      loader = "ld-linux-x86-64.so.2";
    };
    aarch64-linux = {
      asset = "freebuff-linux-arm64.tar.gz";
      sha256 = "a2d440f506b7c67c399d991e80f04f9ff93ba12e444c23bcb082b264052867c5";
      loader = "ld-linux-aarch64.so.1";
    };
    aarch64-darwin = {
      asset = "freebuff-darwin-arm64.tar.gz";
      sha256 = "467754d690f5cef47bf3e51e6615fe9af832e299b418541ea527ef01f1cebe90";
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
