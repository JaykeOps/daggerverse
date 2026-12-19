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
import * as nix from "./nix.ts";
import { releaseConfig, scanConfig } from "./cliff.ts";
import {
  compare,
  isTag,
  isVersion,
  normalize,
  tagOf,
  versionOf,
} from "./version.ts";

const GIT_CLIFF_IMAGE =
  "orhunp/git-cliff:2.14.2@sha256:1e696a381a1b0366bb6ccbb6bd4e50e73473fda88eab3a757b95e0d0d66c9531";
const GIT_IMAGE =
  "alpine/git:v2.54.1@sha256:27279f417b0d0f6267fe22468fb12ecc2dd84783e6b44a6642d1c31f61e174b7";
/** Where the Store is read from, first match wins: the fetched branch, then a local one. */
const STORE_REFS = ["refs/remotes/origin/store", "refs/heads/store"];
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

/** A GitHub Release to create for an existing tag. */
@object()
export class GithubRelease {
  /** The tag, `vX.Y.Z`. */
  @func()
  tag = "";
  /** Changelog section of the tag's Release, for the GitHub Release body. */
  @func()
  notes = "";
}

/** Which plan a `Plan` is; see `Plan`. */
export type PlanKind = "none" | "release" | "catch-up";

/** Whether `kind` is a `PlanKind` this module knows. */
function isPlanKind(kind: string): kind is PlanKind {
  return kind === "none" || kind === "release" || kind === "catch-up";
}

/**
 * A release plan: what a release run would do, without doing it.
 *
 * `kind` says which plan it is:
 *
 * - `none`: nothing since the last `vX.Y.Z` tag bumps the version (only
 *   `feat`, `fix`, breaking changes and `Release-As:` footers do).
 * - `release`: Release `version`: build and push `images`, tag `tag`,
 *   publish `store` and a GitHub Release with `notes`. If the latest tag
 *   has no GitHub Release yet, it is in `earlierGithubReleases` and created
 *   too. A stale Store needs nothing extra: the new Store commit is
 *   cumulative and supersedes it.
 * - `catch-up`: bring the Store up to date with the latest tag `tag`, which
 *   a failed run left without a Store commit (`needsStoreCommit`) and/or a
 *   GitHub Release (`needsGithubRelease`). No new version, tag or images.
 *
 * Consumers must switch on `kind` and fail on kinds they don't know. Fields
 * that do not apply to a kind are empty.
 */
@object()
export class Plan {
  /**
   * `none`, `release` or `catch-up`: always a `PlanKind`. It is typed
   * `string` only because Dagger's TypeScript SDK can't expose a union type.
   */
  @func()
  kind: string = "none" satisfies PlanKind;
  /** Version to release or catch up with, `X.Y.Z` (no `v`). */
  @func()
  version = "";
  /** Git tag of the version, `vX.Y.Z`; created only by a `release` plan. */
  @func()
  tag = "";
  /** Whether the plan appends a commit holding `store` to the `store` branch. */
  @func()
  needsStoreCommit = false;
  /** Whether the plan creates the GitHub Release `tag` with `notes`. */
  @func()
  needsGithubRelease = false;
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
   * Missing GitHub Releases of earlier tags (the latest tag before a
   * `release`), created before this plan's own. Empty unless `release`.
   */
  @func()
  earlierGithubReleases: GithubRelease[] = [];
  /**
   * The full file set of the Store at this Release: repository metadata,
   * the add-on's `config.yaml` with the real version, its cumulative
   * `CHANGELOG.md`, and its docs and icons if present. Never source code or
   * the Dockerfile. Empty unless `needsStoreCommit`.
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
        needsStoreCommit: this.needsStoreCommit,
        needsGithubRelease: this.needsGithubRelease,
        images: this.images.map(({ arch, ref }) => ({ arch, ref })),
        buildVersion: this.buildVersion,
        notes: this.notes,
        earlierGithubReleases: this.earlierGithubReleases.map((
          { tag, notes },
        ) => ({ tag, notes })),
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
    const nothing = () => Promise.resolve([]);
    return await this.byKind("publishImages", {
      none: nothing,
      "catch-up": nothing,
      release: () =>
        Promise.all(
          this.images.map((image) =>
            apply.buildAndPush(
              context,
              image,
              this.buildVersion,
              registryUsername,
              registryPassword,
            )
          ),
        ),
    });
  }

  /**
   * Build the add-on's images with Nix, one per architecture in its
   * `config.yaml`, without pushing anything. Each is the flake's
   * `packages.<system>.addon-image` (`amd64` is `x86_64-linux`, `aarch64` is
   * `aarch64-linux`), built on that architecture's platform, with the
   * `io.hass.version` label set to `buildVersion`.
   *
   * @param source Repository whose root `flake.nix` exposes the add-on image
   * as `packages.<system>.addon-image`, built with
   * `dockerTools.buildLayeredImage`.
   * @param addon Path of the add-on directory (the one holding `config.yaml`)
   * inside the repository.
   */
  @func()
  async buildNixImages(source: Directory, addon: string): Promise<Container[]> {
    return (await this.nixImages(source, addon)).map(([, image]) => image);
  }

  /**
   * Build this plan's images with Nix, as `buildNixImages` does, and push
   * each to its `ref`. Returns the pushed references with their digests;
   * pushes nothing unless the plan is a `release` (a `catch-up` reuses the
   * images pushed for its tag).
   *
   * @param source Repository whose root `flake.nix` exposes the add-on image
   * as `packages.<system>.addon-image`, built with
   * `dockerTools.buildLayeredImage`.
   * @param addon Path of the add-on directory (the one holding `config.yaml`)
   * inside the repository.
   * @param registryUsername User to log in to the images' registry as.
   * @param registryPassword Password or token for the registry, e.g. a
   * `GITHUB_TOKEN` with `packages: write` for GHCR.
   */
  @func({ cache: "never" })
  async publishNixImages(
    source: Directory,
    addon: string,
    registryUsername: string,
    registryPassword: Secret,
  ): Promise<string[]> {
    const nothing = () => Promise.resolve([]);
    return await this.byKind("publishNixImages", {
      none: nothing,
      "catch-up": nothing,
      release: async () => {
        const built = new Map(await this.nixImages(source, addon));
        return await Promise.all(this.images.map((image) => {
          const container = built.get(image.arch);
          if (!container) {
            throw new Error(
              `publishNixImages: no image built for "${image.arch}"`,
            );
          }
          return apply.push(
            container,
            image.ref,
            registryUsername,
            registryPassword,
          );
        }));
      },
    });
  }

  /**
   * Publish this plan on GitHub, in order: push `tag` on the commit checked
   * out in `source`, append one commit holding exactly `store` to the
   * `store` branch (creating it on the first Release), create the
   * `earlierGithubReleases`, and create the GitHub Release `tag` with
   * `notes`. Publishes nothing when there is no Release. A `catch-up` plan
   * pushes no tag and runs only the steps it lists (`needsStoreCommit`,
   * `needsGithubRelease`). Run it only after `publishImages` succeeded.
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
    const remote = `https://github.com/${repository}.git`;
    return await this.byKind("publish", {
      none: () => Promise.resolve("no Release: nothing published"),
      release: async () => {
        const commit = await this.pushTag(source, remote, token);
        const store = await this.pushStore(remote, token);
        const done = [
          `tagged ${commit} as ${this.tag}`,
          `store branch at ${store}`,
        ];
        for (const earlier of this.earlierGithubReleases) {
          const url = await apply.createGithubRelease(
            repository,
            earlier.tag,
            earlier.notes,
            token,
          );
          done.push(`GitHub Release ${url}`);
        }
        const url = await this.createGithubRelease(repository, token);
        done.push(`GitHub Release ${url}`);
        return done.join("\n");
      },
      "catch-up": async () => {
        const done = [`catching up with ${this.tag}`];
        if (this.needsStoreCommit) {
          done.push(`store branch at ${await this.pushStore(remote, token)}`);
        }
        if (this.needsGithubRelease) {
          const url = await this.createGithubRelease(repository, token);
          done.push(`GitHub Release ${url}`);
        }
        return done.join("\n");
      },
    });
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
    const noTag = () => {
      throw new Error(`pushTag: a "${this.kind}" plan creates no tag`);
    };
    return await this.byKind("pushTag", {
      none: noTag,
      "catch-up": noTag,
      release: () => apply.pushTag(source, this.tag, remote, token),
    });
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
    if (!this.needsStoreCommit) {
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
    if (!this.needsGithubRelease) {
      throw new Error("createGithubRelease: the plan has no GitHub Release");
    }
    return await apply.createGithubRelease(
      repository,
      this.tag,
      this.notes,
      token,
    );
  }

  private async nixImages(
    source: Directory,
    addon: string,
  ): Promise<[string, Container][]> {
    const { arch } = readConfig(
      await source.file(`${addon}/config.yaml`).contents(),
    );
    return await nix.buildNixImages(source, arch, this.buildVersion);
  }

  /**
   * Run the handler for this plan's `kind`. Every kind needs a handler, so
   * adding a kind fails type-checking until each caller handles it; a kind
   * this module doesn't know (e.g. from a newer module version) fails.
   */
  private byKind<T>(caller: string, handlers: Record<PlanKind, () => T>): T {
    if (!isPlanKind(this.kind)) {
      throw new Error(`${caller}: unknown plan kind "${this.kind}"`);
    }
    return handlers[this.kind]();
  }
}

/** A plan with `fields` set, and the fields its `kind` and `version` imply. */
function releasePlan(
  fields: Partial<Omit<Plan, "kind">> & { kind: PlanKind },
): Plan {
  const plan = Object.assign(new Plan(), fields);
  if (plan.version) plan.tag = tagOf(plan.version);
  if (plan.kind === "release") {
    plan.buildVersion = plan.version;
    plan.needsStoreCommit = true;
    plan.needsGithubRelease = true;
  }
  return plan;
}

@object()
export class HaAddonRelease {
  /**
   * Plan the next Release of an add-on.
   *
   * The latest tag is the highest `vX.Y.Z` tag in the repository, reachable
   * from the checked-out commit or not. A version at or below it is never
   * released again (once tagged, images are never overwritten).
   *
   * New version-bumping commits are released (`release`) even when the
   * latest tag has no Store commit or no GitHub Release: the new Store
   * commit supersedes the stale Store, and the missing GitHub Release is in
   * `earlierGithubReleases`. Without new version-bumping commits, a latest
   * tag that is behind is brought up to date (`catch-up`).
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
  ): Promise<Plan> {
    const git = gitContainer(source);
    const latest = await highestTag(git);
    let storeBehind = false, githubReleaseMissing = false;
    if (latest) {
      storeBehind = storeIsBehind(
        await storeVersion(git, addon),
        versionOf(latest),
      );
      githubReleaseMissing = releases != null &&
        !releases.map((r) => r.trim()).includes(latest);
    }

    const cliff = gitCliff(source);
    const tag = await nextTag(cliff);
    // Once tagged, images are never overwritten: never release a version at
    // or below the latest tag.
    if (tag && (!latest || compare(versionOf(tag), versionOf(latest)) > 0)) {
      const earlier = githubReleaseMissing
        ? [await tagRelease(checkoutTag(git, latest), latest)]
        : [];
      return await release(source, cliff, addon, tag, earlier);
    }
    if (storeBehind || githubReleaseMissing) {
      return await catchUp(
        git,
        addon,
        latest,
        storeBehind,
        githubReleaseMissing,
      );
    }
    return releasePlan({ kind: "none" });
  }
}

/**
 * The tag of the next Release from the commits since the last tag reachable
 * from the checked-out commit: the newest `Release-As:` footer, else the
 * bumped version. `undefined` when nothing bumps the version.
 */
async function nextTag(cliff: Container): Promise<string | undefined> {
  const releaseAs = releaseAsFooter(
    await unreleasedCommits(cliff, SCAN_CONFIG),
  );
  if (releaseAs) return tagOf(releaseAs);
  const unreleased = await unreleasedCommits(cliff, RELEASE_CONFIG);
  if (!unreleased.some(bumpsVersion)) return undefined;
  return (await run(cliff, RELEASE_CONFIG, ["--bumped-version"])).trim();
}

/** The `release` plan for `tag`, from the checked-out commit. */
async function release(
  source: Directory,
  cliff: Container,
  addon: string,
  tag: string,
  earlierGithubReleases: GithubRelease[],
): Promise<Plan> {
  const version = versionOf(tag);
  const notes = await run(cliff, RELEASE_CONFIG, [
    "--unreleased",
    "--tag",
    tag,
    "--strip",
    "all",
  ]);
  const config = readConfig(
    await source.file(`${addon}/config.yaml`).contents(),
  );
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
    earlierGithubReleases,
    store: await storeFiles(source, addon, version, changelog),
  });
}

/** The repository checked out at `tag`, with `.git`. */
function checkoutTag(git: Container, tag: string): Directory {
  return git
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
}

/** The GitHub Release of `tag`, from the repository checked out at it. */
async function tagRelease(
  atTag: Directory,
  tag: string,
): Promise<GithubRelease> {
  const notes = await run(gitCliff(atTag), RELEASE_CONFIG, [
    "--latest",
    "--strip",
    "all",
  ]);
  return Object.assign(new GithubRelease(), {
    tag,
    notes: withoutHeading(notes),
  });
}

/**
 * The plan that brings the Store up to date with `tag`, which already
 * exists: notes, changelog and Store files are those of the tag's commit,
 * not of later commits.
 */
async function catchUp(
  git: Container,
  addon: string,
  tag: string,
  needsStoreCommit: boolean,
  needsGithubRelease: boolean,
): Promise<Plan> {
  const version = versionOf(tag);
  const atTag = checkoutTag(git, tag);
  let store = dag.directory();
  if (needsStoreCommit) {
    const changelog = await run(gitCliff(atTag), RELEASE_CONFIG, []);
    store = await storeFiles(atTag, addon, version, changelog);
  }
  return releasePlan({
    kind: "catch-up",
    version,
    needsStoreCommit,
    needsGithubRelease,
    notes: needsGithubRelease ? (await tagRelease(atTag, tag)).notes : "",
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
  return !isVersion(store) || compare(store, version) < 0;
}

/**
 * The Store file set of Release `version`, from `source` checked out at the
 * Release commit and its cumulative `changelog`. Fails on a `config.yaml`
 * without `image:` or `arch:`.
 */
async function storeFiles(
  source: Directory,
  addon: string,
  version: string,
  changelog: string,
): Promise<Directory> {
  const configText = await source.file(`${addon}/config.yaml`).contents();
  readConfig(configText);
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
    .withNewFile(`${addon}/config.yaml`, withVersion(configText, version))
    .withNewFile(`${addon}/CHANGELOG.md`, changelog.trim() + "\n");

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

/** git-cliff's view of the commits since the last tag, with `config`. */
async function unreleasedCommits(
  cliff: Container,
  config: string,
): Promise<CliffCommit[]> {
  const json = await run(cliff, config, ["--unreleased", "--context"]);
  return (JSON.parse(json) as CliffRelease[])[0].commits;
}

/**
 * The version set by the newest `Release-As: x.y.z` footer since the last
 * tag, if any.
 */
function releaseAsFooter(unreleased: CliffCommit[]): string | undefined {
  for (const commit of unreleased) {
    const footer = commit.footers.find((f) =>
      f.token.toLowerCase() === "release-as"
    );
    if (!footer) continue;
    const version = normalize(footer.value);
    if (!isVersion(version)) {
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
