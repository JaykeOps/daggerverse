/** Reading and rewriting a Home Assistant add-on's `config.yaml`. */
import { parse } from "yaml";

export type AddonConfig = {
  /** Image name with an `{arch}` placeholder, e.g. `ghcr.io/me/addon-{arch}`. */
  image: string;
  /** Architectures to build, e.g. `amd64`, `aarch64`. */
  arch: string[];
};

/** Read the parts of `config.yaml` a Release needs; fail loudly if missing. */
export function readConfig(text: string): AddonConfig {
  const config = parse(text) ?? {};
  const { image, arch } = config as { image?: unknown; arch?: unknown };
  if (typeof image !== "string" || !image.includes("{arch}")) {
    throw new Error(
      "config.yaml must have an `image:` key containing `{arch}`, " +
        "so Home Assistant pulls prebuilt images",
    );
  }
  if (
    !Array.isArray(arch) || arch.length === 0 ||
    !arch.every((a) => typeof a === "string")
  ) {
    throw new Error("config.yaml must list the add-on's `arch:` values");
  }
  return { image, arch };
}

/** `config.yaml` as published in the Store: the same file with the real version. */
export function withVersion(text: string, version: string): string {
  const line = /^version:.*$/m;
  if (!line.test(text)) {
    throw new Error("config.yaml must have a top-level `version:` key");
  }
  return text.replace(line, `version: "${version}"`);
}
