import {
  Container,
  dag,
  Directory,
  Platform,
  ReturnType,
} from "@dagger.io/dagger";
import { PLATFORMS } from "./apply.ts";

const NIX_IMAGE =
  "nixos/nix:2.36.0@sha256:746280551ddc1c72177d1a597c05eacac86dfaa18d5d649bf86411278bcd5470";

const NIX_SYSTEMS: Record<string, string> = {
  amd64: "x86_64-linux",
  aarch64: "aarch64-linux",
};

type Target = { arch: string; system: string; platform: Platform };

function targetOf(arch: string): Target {
  const system = NIX_SYSTEMS[arch];
  const platform = PLATFORMS[arch];
  if (!system || !platform) {
    throw new Error(`no Nix system for architecture "${arch}"`);
  }
  return { arch, system, platform };
}

export async function buildNixImages(
  source: Directory,
  archs: string[],
  buildVersion: string,
): Promise<[string, Container][]> {
  const targets = archs.map(targetOf);
  return await Promise.all(
    targets.map(async (target): Promise<[string, Container]> => [
      target.arch,
      (await buildNixImage(source, target))
        .withLabel("io.hass.version", buildVersion),
    ]),
  );
}

async function buildNixImage(
  source: Directory,
  { system, platform }: Target,
): Promise<Container> {
  const attr = `packages.${system}.addon-image`;
  const nix = dag.container({ platform }).from(NIX_IMAGE);
  const build = nix
    .withMountedCache(
      "/nix",
      dag.cacheVolume(`ha-addon-release-${NIX_IMAGE}-${system}`),
      { source: nix.directory("/nix") },
    )
    .withDirectory("/src", source)
    .withEnvVariable("ATTR", attr)
    .withExec(["sh", "-euc", BUILD_SCRIPT], { expect: ReturnType.Any });
  if ((await build.exitCode()) !== 0) {
    const stderr = await build.stderr();
    if (stderr.includes("does not provide attribute")) {
      throw new Error(`the flake has no ${attr} output`);
    }
    throw new Error(`nix build of ${attr} failed:\n${stderr}`);
  }
  return dag.container({ platform }).import_(build.file("/image.tar.gz"));
}

const BUILD_SCRIPT = `
out=$(nix --extra-experimental-features "nix-command flakes" \\
  --option filter-syscalls false \\
  build --no-link --print-out-paths "path:/src#$ATTR")
cp "$out" /image.tar.gz
`;
