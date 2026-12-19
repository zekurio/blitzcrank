{
  lib,
  stdenv,
  bun,
  nodejs,
  pnpm_11,
  pnpmConfigHook,
  fetchPnpmDeps,
  component ? "host",
}:
let
  pnpm = pnpm_11.override { nodejs-slim = nodejs; };
  isHost = component == "host";
  pname = if isHost then "blitzcrank" else "blitzcrank-mcp";
  workspace = if isHost then "blitzcrank" else "@blitzcrank/mcp";
in
assert builtins.elem component [
  "host"
  "mcp"
];
stdenv.mkDerivation (finalAttrs: {
  inherit pname;
  version = "0.1.0";

  src = lib.cleanSource ../.;

  nativeBuildInputs = [
    bun
    nodejs
    pnpm
    pnpmConfigHook
  ];

  pnpmDeps = fetchPnpmDeps {
    # Both builds use the same locked workspace dependency store.
    pname = "blitzcrank";
    inherit (finalAttrs) version src;
    inherit pnpm;
    fetcherVersion = 4;
    hash = "sha256-yP1r+t4bRDdi9m8jVimCM7IefobOXo9mvjy0YiWU1io=";
  };

  # Bun standalone executables append their embedded bytecode bundle to the
  # ELF binary; strip/patchelf would truncate or corrupt that trailer.
  dontStrip = true;
  dontPatchELF = true;

  buildPhase = ''
    runHook preBuild
    pnpm --filter ${lib.escapeShellArg workspace} build
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    install -Dm755 packages/${component}/dist/${pname} $out/bin/${pname}
    ${lib.optionalString isHost ''
      mkdir -p $out/lib/${pname}
      cp -r packages/host/skills $out/lib/${pname}/
    ''}
    runHook postInstall
  '';

  meta = {
    description =
      if isHost then
        "Agentic chat helper for the Silo/Arr homelab stack"
      else
        "MCP server for the Silo/Arr homelab stack";
    license = lib.licenses.mit;
    mainProgram = pname;
    platforms = lib.platforms.linux;
  };
})
