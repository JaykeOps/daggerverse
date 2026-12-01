/** Release versions (`X.Y.Z`) and their git tags (`vX.Y.Z`). */

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** Whether `text` is a version `X.Y.Z`. */
export function isVersion(text: string): boolean {
  return VERSION.test(text);
}

/** Whether `text` is a Release tag `vX.Y.Z`. */
export function isTag(text: string): boolean {
  return text.startsWith("v") && isVersion(text.slice(1));
}

/** The tag of a version: `1.2.3` → `v1.2.3`. */
export function tagOf(version: string): string {
  if (!isVersion(version)) throw new Error(`not a version: "${version}"`);
  return `v${version}`;
}

/** The version of a tag: `v1.2.3` → `1.2.3`. */
export function versionOf(tag: string): string {
  if (!isTag(tag)) throw new Error(`not a Release tag: "${tag}"`);
  return tag.slice(1);
}

/** `1.2.3` or `v1.2.3` → `1.2.3`, for versions written by people. */
export function normalize(text: string): string {
  return text.trim().replace(/^v/, "");
}

/**
 * Compare two versions `X.Y.Z`: negative if `a` is older than `b`, zero if
 * equal, positive if newer.
 */
export function compare(a: string, b: string): number {
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function parts(version: string): number[] {
  const m = VERSION.exec(version);
  if (!m) throw new Error(`not a version: "${version}"`);
  return m.slice(1).map(Number);
}
