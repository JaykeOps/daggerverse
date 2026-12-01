/**
 * Plan and publish Releases of a Home Assistant add-on from Conventional
 * Commits.
 *
 * The plan function reads the git history of a source directory with
 * git-cliff and returns what the next Release would be, without publishing
 * anything. The plan's apply functions (`publishImages`, `publish`) carry it
 * out and decide nothing themselves.
 */
import {
  Container,
  dag,
  Directory,
  func,
  object,
  Secret,
} from "@dagger.io/dagger";
import { parse } from "yaml";
import { readConfig, withVersion } from "./addon.ts";
import * as apply from "./apply.ts";
import { releaseConfig, scanConfig } from "./cliff.ts";
import { compare, isTag, versionOf } from "./version.ts";

const GIT_CLIFF_IMAGE = "orhunp/git-cliff:2.14.2";
const GIT_IMAGE =
  "alpine/git:v2.54.1@sha256:27279f417b0d0f6267fe22468fb12ecc2dd84783e6b44a6642d1c31f61e174b7";
/** Where the Store is read from, first match wins: the fetched branch, then a local one. */
const STORE_REFS = ["refs/remotes/origin/store", "refs/heads/store"];
const SEMVER_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
const RELEASE_CONFIG = "/release.toml";
const SCAN_CONFIG = "/scan.toml";

/** Repository metadata files Home Assistant reads at the repository root. */
const REPOSITORY_FILES = [
  "repository.yaml",
  "repository.yml",
  "repository.json",
];
/** Add-on files copied to the Store as-is when present. */
const ADDON_FILES = ["README.md", "DOCS.md", "icon.png", "logo.png"];

/** An image to build and push for one architecture. */
@object()
export class Image {
  /** Home Assistant architecture name, e.g. `amd64` or `aarch64`. */
  @func()
  arch = "";
  /** Full image reference, e.g. `ghcr.io/me/addon-amd64:1.2.3`. */
  @func()
  ref = "";
}

/**
 * A release plan: what a release run would do, without doing it.
 *
 * `kind` says which plan it is:
 *
 * - `none`: nothing since the last `vX.Y.Z` tag bumps the version (only
 *   `feat`, `fix`, breaking changes and `Release-As:` footers do).
 * - `release`: Release `version`: build and push `images`, tag `tag`,
 *   publish `store` and a GitHub Release with `notes`.
 * - `catch-up`: bring the Store up to date with the latest tag `tag`, which
 *   a failed run left without a Store commit (`storeCommit`) and/or a GitHub
 *   Release (`githubRelease`). No new version, tag or images.
 *
 * Consumers must switch on `kind` and fail on kinds they don't know. Fields
 * that do not apply to a kind are empty.
 */
@object()
export class ReleasePlan {
  /** `none`, `release` or `catch-up`. */
  @func()
  kind = "none";
  /** Version to release or catch up with, `X.Y.Z` (no `v`). */
  @func()
  version = "";
  /** Git tag of the version, `vX.Y.Z`; created only by a `release` plan. */
  @func()
  tag = "";
  /** Whether the plan appends a commit holding `store` to the `store` branch. */
  @func()
  storeCommit = false;
  /** Whether the plan creates the GitHub Release `tag` with `notes`. */
  @func()
  githubRelease = false;
  /** Images to build and push, one per architecture. */
  @func()
  images: Image[] = [];
  /** Value of the `BUILD_VERSION` build argument: the version, `X.Y.Z`. */
  @func()
  buildVersion = "";
  /** Changelog section of this Release, for the GitHub Release body. */
  @func()
  notes = "";
  /**
   * The full file set of the Store at this Release: repository metadata,
   * the add-on's `config.yaml` with the real version, its cumulative
   * `CHANGELOG.md`, and its docs and icons if present. Never source code or
   * the Dockerfile. Empty unless `storeCommit`.
   */
  @func()
  store: Directory = dag.directory();

  /** The whole plan as JSON, for reading or scripting. */
  @func()
  async json(): Promise<string> {
    const files = (await this.store.glob("**/*"))
      .filter((f) => !f.endsWith("/"))
      .sort();
    return JSON.stringify(
      {
        kind: this.kind,
        version: this.version,
        tag: this.tag,
        storeCommit: this.storeCommit,
        githubRelease: this.githubRelease,
        images: this.images.map(({ arch, ref }) => ({ arch, ref })),
        buildVersion: this.buildVersion,
        notes: this.notes,
        store: files,
      },
      null,
      2,
    );
  }

  /**
   * Build and push this plan's images, one per architecture, with
   * `BUILD_VERSION` set to `buildVersion`. Returns the pushed references
   * with their digests; pushes nothing unless the plan is a `release` (a
   * `catch-up` reuses the images pushed for its tag).
   *
   * @param context Build context of the add-on (the directory holding its
   * Dockerfile).
   * @param registryUsername User to log in to the images' registry as.
   * @param registryPassword Password or token for the registry, e.g. a
   * `GITHUB_TOKEN` with `packages: write` for GHCR.
   */
  @func({ cache: "never" })
  async publishImages(
    context: Directory,
    registryUsername: string,
    registryPassword: Secret,
  ): Promise<string[]> {
    switch (this.kind) {
      case "none":
      case "catch-up":
        return [];
      case "release":
        return await Promise.all(
          this.images.map((image) =>
            apply.buildAndPush(
              context,
              image,
              this.buildVersion,
              registryUsername,
              registryPassword,
            )
          ),
        );
      default:
        throw new Error(`publishImages: unknown plan kind "${this.kind}"`);
    }
  }

  /**
   * Publish this plan on GitHub, in order: push `tag` on the commit checked
   * out in `source`, append one commit holding exactly `store` to the
   * `store` branch (creating it on the first Release), and create the
   * GitHub Release `tag` with `notes`. Publishes nothing when there is no
   * Release. A `catch-up` plan pushes no tag and runs only the steps it
   * lists (`storeCommit`, `githubRelease`). Run it only after
   * `publishImages` succeeded.
   *
   * @param source Repository at the commit to tag, with its `.git` directory.
   * @param repository GitHub repository, `owner/name`.
   * @param token GitHub token with `contents: write` on `repository`.
   */
  @func({ cache: "never" })
  async publish(
    source: Directory,
    repository: string,
    token: Secret,
  ): Promise<string> {
    switch (this.kind) {
      case "none":
        return "no Release: nothing published";
      case "release": {
        const remote = `https://github.com/${repository}.git`;
        const commit = await this.pushTag(source, remote, token);
        const store = await this.pushStore(remote, token);
        const url = await this.createGithubRelease(repository, token);
        return [
          `tagged ${commit} as ${this.tag}`,
          `store branch at ${store}`,
          `GitHub Release ${url}`,
        ].join("\n");
      }
      case "catch-up": {
        const remote = `https://github.com/${repository}.git`;
        const done = [`catching up with ${this.tag}`];
        if (this.storeCommit) {
          done.push(`store branch at ${await this.pushStore(remote, token)}`);
        }
        if (this.githubRelease) {
          const url = await this.createGithubRelease(repository, token);
          done.push(`GitHub Release ${url}`);
        }
        return done.join("\n");
      }
      default:
        throw new Error(`publish: unknown plan kind "${this.kind}"`);
    }
  }

  /**
   * Push `tag` to `remote`, on the commit checked out in `source`. Never
   * moves a tag: fails if it exists on another commit. Returns the tagged
   * commit. One step of `publish`.
   *
   * @param source Repository at the commit to tag, with its `.git` directory.
   * @param remote Git URL to push to, e.g. `https://github.com/owner/name.git`.
   * @param token Token for HTTPS remotes.
   */
  @func({ cache: "never" })
  async pushTag(
    source: Directory,
    remote: string,
    token: Secret,
  ): Promise<string> {
    if (this.kind !== "release") {
      throw new Error(`pushTag: a "${this.kind}" plan creates no tag`);
    }
    return await apply.pushTag(source, this.tag, remote, token);
  }

  /**
   * Append one commit to the `store` branch of `remote` whose files are
   * exactly `store`, creating the branch as an orphan if it doesn't exist.
   * Fast-forward only. Returns the new commit. One step of `publish`.
   *
   * @param remote Git URL to push to, e.g. `https://github.com/owner/name.git`.
   * @param token Token for HTTPS remotes.
   */
  @func({ cache: "never" })
  async pushStore(remote: string, token: Secret): Promise<string> {
    if (!this.storeCommit) {
      throw new Error("pushStore: the plan has no Store commit");
    }
    return await apply.pushStore(
      this.store,
      `release: ${this.tag}`,
      remote,
      token,
    );
  }

  /**
   * Create the GitHub Release `tag` with `notes` as its body; the tag must
   * already exist on GitHub. Returns the Release's URL. One step of
   * `publish`.
   *
   * @param repository GitHub repository, `owner/name`.
   * @param token GitHub token with `contents: write` on `repository`.
   */
  @func({ cache: "never" })
  async createGithubRelease(
    repository: string,
    token: Secret,
  ): Promise<string> {
    if (!this.githubRelease) {
      throw new Error("createGithubRelease: the plan has no GitHub Release");
    }
    return await apply.createGithubRelease(
      repository,
      this.tag,
      this.notes,
      token,
    );
  }
}

function releasePlan(f: Partial<ReleasePlan>): ReleasePlan {
  const p = Object.assign(new ReleasePlan(), f);
  if (p.version) p.tag = `v${p.version}`;
  if (p.kind === "release") {
    p.buildVersion = p.version;
    p.storeCommit = true;
    p.githubRelease = true;
  }
  return p;
}

@object()
export class Release {
  /**
   * Plan the next Release of an add-on.
   *
   * The latest tag is the highest `vX.Y.Z` tag in the repository, reachable
   * from the checked-out commit or not. A version at or below it is never
   * released again (once tagged, images are never overwritten).
   *
   * When the latest tag has
   * no Store commit, or no GitHub Release, the plan brings the Store up to
   * date with it (`catch-up`) and releases nothing new, even if there are
   * version-bumping commits: those are released by the next run.
   *
   * @param source Repository at the commit to release. It must include the
   * `.git` directory with full history and tags, and the `store` branch as
   * `origin/store` or `store` if it exists.
   * @param addon Path of the add-on directory (the one holding `config.yaml`)
   * inside the repository.
   * @param releases Tags that have a GitHub Release. When left out, every
   * tag is assumed to have one.
   */
  @func()
  async plan(
    source: Directory,
    addon: string,
    releases?: string[],
  ): Promise<ReleasePlan> {
    const git = gitContainer(source);
    const latest = await highestTag(git);
    if (latest) {
      const version = latest.replace(/^v/, "");
      const storeCommit = storeIsBehind(
        await storeVersion(git, addon),
        version,
      );
      const githubRelease = releases != null &&
        !releases.map((r) => r.trim()).includes(latest);
      if (storeCommit || githubRelease) {
        return await catchUp(git, addon, version, storeCommit, githubRelease);
      }
    }

    const cliff = gitCliff(source);
    const unreleased = await context(cliff, RELEASE_CONFIG);
    const releaseAs = releaseAsFooter(await context(cliff, SCAN_CONFIG));
    if (!unreleased.commits.some(bumpsVersion) && !releaseAs) {
      return releasePlan({ kind: "none" });
    }

    const tag = releaseAs
      ? `v${releaseAs}`
      : (await run(cliff, RELEASE_CONFIG, ["--bumped-version"])).trim();
    const notes = await run(cliff, RELEASE_CONFIG, [
      "--unreleased",
      "--tag",
      tag,
      "--strip",
      "all",
    ]);
    const version = tag.replace(/^v/, "");
    // Once tagged, images are never overwritten: never release a version at
    // or below one that is already tagged.
    if (latest && compare(version, versionOf(latest)) <= 0) {
      return releasePlan({ kind: "none" });
    }
    const configText = await source.file(`${addon}/config.yaml`).contents();
    const config = readConfig(configText);
    const changelog = await run(cliff, RELEASE_CONFIG, ["--tag", tag]);
    return releasePlan({
      kind: "release",
      version,
      images: config.arch.map((arch) =>
        Object.assign(new Image(), {
          arch,
          ref: `${config.image.replaceAll("{arch}", arch)}:${version}`,
        })
      ),
      notes: withoutHeading(notes),
      store: await storeFiles(source, addon, {
        config: withVersion(configText, version),
        changelog: changelog.trim() + "\n",
      }),
    });
  }
}

/**
 * The plan that brings the Store up to date with `version`, whose tag
 * already exists: notes, changelog and Store files are those of the tag's
 * commit, not of later commits.
 */
async function catchUp(
  git: Container,
  addon: string,
  version: string,
  storeCommit: boolean,
  githubRelease: boolean,
): Promise<ReleasePlan> {
  const tag = `v${version}`;
  const atTag = git
    .withEnvVariable("TAG", tag)
    .withExec([
      "sh",
      "-euc",
      `cp -a /repo /at
cd /at
git -c advice.detachedHead=false checkout -q -f "refs/tags/$TAG^{commit}"
git clean -q -f -d -x`,
    ])
    .directory("/at");
  const cliff = gitCliff(atTag);
  const notes = await run(cliff, RELEASE_CONFIG, [
    "--latest",
    "--strip",
    "all",
  ]);
  let store = dag.directory();
  if (storeCommit) {
    const configText = await atTag.file(`${addon}/config.yaml`).contents();
    readConfig(configText); // fail on a config without `image:`, as a release does
    const changelog = await run(cliff, RELEASE_CONFIG, []);
    store = await storeFiles(atTag, addon, {
      config: withVersion(configText, version),
      changelog: changelog.trim() + "\n",
    });
  }
  return releasePlan({
    kind: "catch-up",
    version,
    storeCommit,
    githubRelease,
    notes: githubRelease ? withoutHeading(notes) : "",
    store,
  });
}

/** A container with git and `source` at `/repo`. */
function gitContainer(source: Directory): Container {
  return dag
    .container()
    .from(GIT_IMAGE)
    .withDirectory("/repo", source)
    .withWorkdir("/repo")
    .withExec(["git", "config", "--global", "safe.directory", "*"]);
}

/**
 * The highest `vX.Y.Z` tag in the repository, or "". Every tag counts, not
 * only those reachable from the checked-out commit: a rerun of an older run
 * must see the versions later runs already released.
 */
async function highestTag(git: Container): Promise<string> {
  const tags = await git
    .withExec(["git", "tag", "--list", "--sort=-v:refname"])
    .stdout();
  return tags.split("\n").map((t) => t.trim()).find(isTag) ?? "";
}

/**
 * The add-on version the Store shows: `version:` in the add-on's
 * `config.yaml` at the tip of the `store` branch. "" when there is no Store
 * branch or no such file.
 */
async function storeVersion(git: Container, addon: string): Promise<string> {
  const config = await git
    .withEnvVariable("FILE", `${addon}/config.yaml`)
    .withExec([
      "sh",
      "-uc",
      `for ref in ${STORE_REFS.join(" ")}; do
  if git rev-parse -q --verify "$ref^{commit}" >/dev/null; then
    git show "$ref:$FILE" 2>/dev/null
    exit 0
  fi
done`,
    ])
    .stdout();
  const version = (parse(config) as { version?: unknown } | null)?.version;
  return version == null ? "" : String(version);
}

/**
 * Whether the Store shows a version older than `version`. A Store that is
 * ahead (a rerun of an older run) is never rolled back.
 */
function storeIsBehind(store: string, version: string): boolean {
  const s = SEMVER_TAG.exec(`v${store}`);
  if (!s) return true;
  const v = SEMVER_TAG.exec(`v${version}`)!;
  for (let i = 1; i <= 3; i++) {
    if (Number(s[i]) !== Number(v[i])) return Number(s[i]) < Number(v[i]);
  }
  return false;
}

/** Build the Store file set from the source and the generated files. */
async function storeFiles(
  source: Directory,
  addon: string,
  generated: { config: string; changelog: string },
): Promise<Directory> {
  const rootEntries = await source.entries();
  const metadata = REPOSITORY_FILES.find((f) => rootEntries.includes(f));
  if (!metadata) {
    throw new Error(
      `repository metadata (${REPOSITORY_FILES.join(", ")}) not found`,
    );
  }
  let store = dag
    .directory()
    .withFile(metadata, source.file(metadata))
    .withNewFile(`${addon}/config.yaml`, generated.config)
    .withNewFile(`${addon}/CHANGELOG.md`, generated.changelog);

  const addonEntries = await source.directory(addon).entries();
  for (const f of ADDON_FILES.filter((f) => addonEntries.includes(f))) {
    store = store.withFile(`${addon}/${f}`, source.file(`${addon}/${f}`));
  }
  return store;
}

/** The parts of git-cliff's `--context` output the plan reads. */
type CliffCommit = {
  raw_message: string;
  breaking: boolean;
  footers: { token: string; value: string }[];
};
type CliffRelease = { commits: CliffCommit[] };

/**
 * Only a feature, a fix or a breaking change (of any type) causes a Release.
 * Other types (`perf`, `build`, ...) wait for the next one.
 */
function bumpsVersion(commit: CliffCommit): boolean {
  return commit.breaking || /^(feat|fix)(\(.*?\))?!?:/.test(commit.raw_message);
}

function gitCliff(source: Directory): Container {
  return dag
    .container()
    .from(GIT_CLIFF_IMAGE)
    .withDirectory("/repo", source)
    .withWorkdir("/repo")
    .withNewFile(RELEASE_CONFIG, releaseConfig)
    .withNewFile(SCAN_CONFIG, scanConfig);
}

async function run(cliff: Container, config: string, args: string[]) {
  return await cliff
    .withExec(["git-cliff", "--config", config, ...args])
    .stdout();
}

/** git-cliff's view of the commits since the last tag. */
async function context(
  cliff: Container,
  config: string,
): Promise<CliffRelease> {
  const json = await run(cliff, config, ["--unreleased", "--context"]);
  return (JSON.parse(json) as CliffRelease[])[0];
}

/**
 * The version set by the newest `Release-As: x.y.z` footer since the last
 * tag, if any.
 */
function releaseAsFooter(unreleased: CliffRelease): string | undefined {
  for (const commit of unreleased.commits) {
    const footer = commit.footers.find((f) =>
      f.token.toLowerCase() === "release-as"
    );
    if (!footer) continue;
    const version = footer.value.trim().replace(/^v/, "");
    if (!/^\d+\.\d+\.\d+$/.test(version)) {
      throw new Error(
        `Release-As footer must be a version x.y.z, got "${footer.value}"`,
      );
    }
    return version;
  }
  return undefined;
}

/** Drop the `## [X.Y.Z] - date` line: the GitHub Release has its own title. */
function withoutHeading(section: string): string {
  return section.replace(/^\s*## .*\n/, "").trim() + "\n";
}
