/**
 * Carrying out the steps of a release plan. Nothing here decides anything:
 * every value (refs, build argument, tag, Store files, notes) comes from the
 * plan, and every step fails loudly instead of working around a problem.
 * The one documented exception is in `createGithubRelease`.
 */
import {
  Container,
  dag,
  Directory,
  Platform,
  ReturnType,
  Secret,
} from "@dagger.io/dagger";

/** Alpine with git and gh, pinned by digest. */
const TOOLS_IMAGE =
  "alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2";

/** The commit author of Store commits: the identity of `GITHUB_TOKEN`. */
const BOT_NAME = "github-actions[bot]";
const BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";

/** Home Assistant architecture names and the platforms their images are built for. */
export const PLATFORMS: Record<string, Platform> = {
  amd64: "linux/amd64" as Platform,
  aarch64: "linux/arm64" as Platform,
};

/**
 * Build the add-on image for one architecture and push it to `ref`. Returns
 * the pushed reference with its digest.
 */
export async function buildAndPush(
  context: Directory,
  image: { arch: string; ref: string },
  buildVersion: string,
  registryUsername: string,
  registryPassword: Secret,
): Promise<string> {
  const platform = PLATFORMS[image.arch];
  if (!platform) throw new Error(`unknown architecture "${image.arch}"`);
  return await push(
    context.dockerBuild({
      platform,
      buildArgs: [{ name: "BUILD_VERSION", value: buildVersion }],
    }),
    image.ref,
    registryUsername,
    registryPassword,
  );
}

export async function push(
  container: Container,
  ref: string,
  registryUsername: string,
  registryPassword: Secret,
): Promise<string> {
  return await container
    .withRegistryAuth(registryHost(ref), registryUsername, registryPassword)
    .publish(ref);
}

/** `ghcr.io/me/addon-amd64:1.2.3` → `ghcr.io`. */
function registryHost(ref: string): string {
  const first = ref.split("/")[0];
  return first.includes(".") || first.includes(":") ? first : "docker.io";
}

/**
 * A container with git and gh, authenticated with `token` for HTTPS git
 * remotes and gh. Its execs are never cached: every call really runs.
 */
function tools(token: Secret): Container {
  return dag
    .container()
    .from(TOOLS_IMAGE)
    .withExec(["apk", "add", "--no-cache", "git", "github-cli"])
    .withSecretVariable("GITHUB_TOKEN", token)
    .withSecretVariable("GH_TOKEN", token)
    .withExec(["git", "config", "--global", "user.name", BOT_NAME])
    .withExec(["git", "config", "--global", "user.email", BOT_EMAIL])
    .withExec(["git", "config", "--global", "safe.directory", "*"])
    .withExec([
      "git",
      "config",
      "--global",
      "credential.helper",
      '!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f',
    ])
    .withEnvVariable("NO_CACHE", `${Date.now()}-${Math.random()}`);
}

/**
 * Push `tag` to `remote`, pointing at the commit checked out in `source`.
 * Never moves a tag: fails if it exists there on another commit. Returns the
 * tagged commit.
 */
export async function pushTag(
  source: Directory,
  tag: string,
  remote: string,
  token: Secret,
): Promise<string> {
  return (await tools(token)
    .withDirectory("/repo", source)
    .withWorkdir("/repo")
    .withEnvVariable("TAG", tag)
    .withEnvVariable("REMOTE", remote)
    .withExec([
      "sh",
      "-euc",
      `git push -q "$REMOTE" "HEAD:refs/tags/$TAG"
git rev-parse HEAD`,
    ])
    .stdout()).trim();
}

/**
 * Append one commit to the `store` branch of `remote` whose tree is exactly
 * `files`, creating the branch as an orphan when it doesn't exist yet. The
 * push is fast-forward only. Returns the new commit.
 */
export async function pushStore(
  files: Directory,
  message: string,
  remote: string,
  token: Secret,
): Promise<string> {
  return (await tools(token)
    .withDirectory("/store", files)
    .withEnvVariable("REMOTE", remote)
    .withEnvVariable("MESSAGE", message)
    .withExec(["sh", "-euc", STORE_SCRIPT])
    .stdout()).trim();
}

const STORE_SCRIPT = `
git init -q /work
cd /work
parent=""
set +e
git ls-remote --exit-code --heads "$REMOTE" refs/heads/store >/dev/null
found=$?
set -e
case $found in
  0) git fetch -q --depth=1 "$REMOTE" refs/heads/store
     parent="-p $(git rev-parse FETCH_HEAD)" ;;
  2) echo "store branch doesn't exist yet; creating it" >&2 ;;
  *) echo "can't read $REMOTE" >&2; exit 1 ;;
esac
export GIT_INDEX_FILE=/work/store-index GIT_WORK_TREE=/store
git add -A .
tree=$(git write-tree)
commit=$(git commit-tree "$tree" $parent -m "$MESSAGE")
git push -q "$REMOTE" "$commit:refs/heads/store"
echo "$commit"
`;

/**
 * Create the GitHub Release `tag` in `repository` with `notes` as its body.
 * Returns the Release URL.
 *
 * The one failure this tolerates: when the repository has immutable releases
 * and `tag` was used by a release that has since been deleted, GitHub refuses
 * any new release for `tag`, forever. Nothing can bring that Release back, so
 * this logs a warning and returns instead of failing every later run.
 */
export async function createGithubRelease(
  repository: string,
  tag: string,
  notes: string,
  token: Secret,
): Promise<string> {
  const run = tools(token)
    .withNewFile("/notes.md", notes)
    .withExec([
      "gh",
      "release",
      "create",
      tag,
      "--repo",
      repository,
      "--title",
      tag,
      "--notes-file",
      "/notes.md",
      "--verify-tag",
    ], { expect: ReturnType.Any });
  if ((await run.exitCode()) === 0) return (await run.stdout()).trim();
  const stderr = await run.stderr();
  if (stderr.includes("used by an immutable release")) {
    const skipped =
      `skipped: ${tag} was used by a deleted immutable release, so GitHub ` +
      `allows no new release for it`;
    console.error(`warning: ${skipped}`);
    return skipped;
  }
  throw new Error(`gh release create ${tag} failed:\n${stderr}`);
}
