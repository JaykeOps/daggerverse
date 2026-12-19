import {
  CacheSharingMode,
  Container,
  dag,
  Directory,
  ReturnType,
} from "@dagger.io/dagger";
import { Architecture, ARCHITECTURES } from "./architecture.ts";

const NIX_IMAGE =
  "nixos/nix:2.36.0@sha256:746280551ddc1c72177d1a597c05eacac86dfaa18d5d649bf86411278bcd5470";

type Target = Architecture & { arch: string };

function targetOf(arch: string): Target {
  const architecture = ARCHITECTURES[arch];
  if (!architecture) {
    throw new Error(`no Nix system for architecture "${arch}"`);
  }
  return { arch, ...architecture };
}

export async function buildImages<T extends { arch: string }>(
  source: Directory,
  images: T[],
  buildVersion: string,
  rebuild = false,
): Promise<(T & { container: Container })[]> {
  const targets = images.map((image) => targetOf(image.arch));
  return await Promise.all(
    images.map(async (image, i) => ({
      ...image,
      container: withBuildVersion(
        await buildImage(source, targets[i], rebuild),
        buildVersion,
      ),
    })),
  );
}

function withBuildVersion(image: Container, buildVersion: string): Container {
  return buildVersion
    ? image.withLabel("io.hass.version", buildVersion)
    : image;
}

async function buildImage(
  source: Directory,
  { system, platform }: Target,
  rebuild: boolean,
): Promise<Container> {
  const attr = `packages.${system}.addon-image`;
  const nixContainer = dag.container({ platform }).from(NIX_IMAGE);
  const build = nixContainer
    .withMountedCache(
      "/nix",
      dag.cacheVolume(`ha-addon-release-${NIX_IMAGE}-${system}`),
      {
        source: nixContainer.directory("/nix"),
        sharing: CacheSharingMode.Locked,
      },
    )
    .withDirectory("/src", source)
    .withEnvVariable("ATTR", attr)
    .with((c) =>
      rebuild ? c.withEnvVariable("REBUILD", crypto.randomUUID()) : c
    )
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
nix() { command nix --extra-experimental-features "nix-command flakes" "$@"; }
out=$(nix build --no-link --print-out-paths "path:/src#$ATTR")
if [ -n "\${REBUILD:-}" ]; then
  nix build --no-link --rebuild "path:/src#$ATTR"
fi
cp "$out" /image.tar.gz
`;
