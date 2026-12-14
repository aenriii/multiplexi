# the host CLI: tools/multiplexi.py with cryptography and ffmpeg on hand
{
  lib,
  stdenvNoCC,
  python3,
  makeWrapper,
  ffmpeg-headless,
}:
let
  python = python3.withPackages (p: [ p.cryptography ]);
in
stdenvNoCC.mkDerivation {
  pname = "multiplexi";
  version = "0.1.0";

  src = lib.fileset.toSource {
    root = ../tools;
    fileset = ../tools/multiplexi.py;
  };

  nativeBuildInputs = [ makeWrapper ];
  dontBuild = true;

  installPhase = ''
    runHook preInstall
    install -Dm644 multiplexi.py $out/libexec/multiplexi/multiplexi.py
    makeWrapper ${lib.getExe python} $out/bin/multiplexi \
      --add-flags $out/libexec/multiplexi/multiplexi.py \
      --suffix PATH : ${lib.makeBinPath [ ffmpeg-headless ]}
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    $out/bin/multiplexi --help > /dev/null
  '';

  meta = {
    description = "Host an encrypted watch party from local video files";
    mainProgram = "multiplexi";
    platforms = lib.platforms.unix;
  };
}
