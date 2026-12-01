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
import { readConfig, withVersion } from "./addon.ts";
import * as apply from "./apply.ts";
import { releaseConfig, scanConfig } from "./cliff.ts";

const GIT_CLIFF_IMAGE = "orhunp/git-cliff:2.14.2";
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
 *
 * More kinds will be added (bringing the Store up to date with the latest
 * tag), so consumers must switch on `kind` and fail on kinds they don't
 * know. Fields that do not apply to a kind are empty.
 */
@object()
export class ReleasePlan {
  /** `none` or `release`. */
  @func()
  kind = "none";
  /** Version to release, `X.Y.Z` (no `v`). */
  @func()
  version = "";
  /** Git tag to create, `vX.Y.Z`. */
  @func()
  tag = "";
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
   * the Dockerfile. Empty when there is no Release.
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
   * with their digests; pushes nothing when there is no Release.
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
   * Release. Run it only after `publishImages` succeeded.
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
    if (!this.tag) throw new Error("pushTag: the plan has no tag");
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
    if (!this.tag) throw new Error("pushStore: the plan has no Store commit");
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
    if (!this.tag) {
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
  if (p.version) {
    p.tag = `v${p.version}`;
    p.buildVersion = p.version;
  }
  return p;
}

@object()
export class Release {
  /**
   * Plan the next Release of an add-on.
   *
   * @param source Repository at the commit to release. It must include the
   * `.git` directory with full history and tags.
   * @param addon Path of the add-on directory (the one holding `config.yaml`)
   * inside the repository.
   */
  @func()
  async plan(source: Directory, addon: string): Promise<ReleasePlan> {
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
