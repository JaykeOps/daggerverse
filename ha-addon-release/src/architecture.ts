import { Platform } from "@dagger.io/dagger";

export type Architecture = { platform: Platform; system: string };

export const ARCHITECTURES: Record<string, Architecture> = {
  amd64: { platform: "linux/amd64" as Platform, system: "x86_64-linux" },
  aarch64: { platform: "linux/arm64" as Platform, system: "aarch64-linux" },
};
