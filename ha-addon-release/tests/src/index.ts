/**
 * Tests for the ha-addon-release module's plan function.
 *
 * Each test builds a throwaway git repository (and optionally its Store
 * branch) inside a container, calls `plan` on it and checks only the
 * returned plan.
 *
 * Run every test with `dagger -m ha-addon-release/tests call all`, or a single one
 * with e.g. `dagger -m ha-addon-release/tests call no-tags-plans-first-release`.
 */
import { Container, dag, Directory, func, object } from "@dagger.io/dagger";
import type { HaAddonReleasePlan as Plan } from "@dagger.io/dagger";
import assert from "node:assert/strict";

const GIT_IMAGE = "alpine/git:v2.54.1";
const ADDON = "myaddon";
const NIX_SYSTEMS = ["x86_64-linux", "aarch64-linux"];
const NIXPKGS = {
  owner: "NixOS",
  repo: "nixpkgs",
  rev: "d233902339c02a9c334e7e593de68855ad26c4cb",
  narHash: "sha256-30sZNZoA1cqF5JNO9fVX+wgiQYjB7HJqqJ4ztCDeBZE=",
  lastModified: 1778869304,
};
const FLAKE_LOCK = JSON.stringify({
  nodes: {
    nixpkgs: {
      locked: { ...NIXPKGS, type: "github" },
      original: {
        owner: NIXPKGS.owner,
        repo: NIXPKGS.repo,
        rev: NIXPKGS.rev,
        type: "github",
      },
    },
    root: { inputs: { nixpkgs: "nixpkgs" } },
  },
  root: "root",
  version: 7,
});

function flake(packages: Record<string, string>): string {
  const systems = NIX_SYSTEMS.map((s) => `"${s}"`).join(" ");
  const attrs = Object.entries(packages)
    .map(([name, expr]) => `${name} = ${expr};`)
    .join(" ");
  return `{
  inputs.nixpkgs.url = "github:${NIXPKGS.owner}/${NIXPKGS.repo}/${NIXPKGS.rev}";
  outputs = { nixpkgs, ... }: {
    packages = nixpkgs.lib.genAttrs [ ${systems} ] (system:
      let pkgs = nixpkgs.legacyPackages.\${system}; in { ${attrs} });
  };
}
`;
}

const ADDON_IMAGE = `pkgs.dockerTools.buildLayeredImage {
  name = "${ADDON}";
  contents = [
    (pkgs.runCommand "${ADDON}-src" { } "mkdir -p $out/app && cp -r \${./${ADDON}/src} $out/app/src")
  ];
  config.Labels = { "io.hass.type" = "addon"; };
}`;

/** A commit in a throwaway repository: a message and optionally a tag. */
type Step = { commit: string; tag?: string };

/**
 * What has been published from a throwaway repository.
 *
 * - `store`: tags that have a Store commit, oldest first. Defaults to every
 *   tag. They are written to `origin/store`, as `actions/checkout` with
 *   `fetch-depth: 0` leaves them.
 * - `releases`: tags that have a GitHub Release, passed to `plan`. Left out
 *   by default, which means "not known".
 * - `checkout`: a revision (tag or e.g. `HEAD~1`) to check out instead of
 *   the last commit.
 */
type Published = { store?: string[]; releases?: string[]; checkout?: string };

type RepoContents = { arch?: string[]; flake?: string };

/**
 * Build a git repository shaped like a Home Assistant add-on repository:
 * repository metadata at the root and the add-on (config, Dockerfile,
 * source, docs and icon) in its own directory. Each step makes one commit.
 */
function repo(
  steps: Step[],
  published: Published = {},
  contents: RepoContents = {},
): Directory {
  const arch = contents.arch ?? ["amd64", "aarch64"];
  const storeTags = published.store ??
    steps.flatMap((s) => (s.tag ? [s.tag] : []));
  const history = steps
    .map((s, i) => {
      const lines = [
        `echo ${i} > ${ADDON}/src/step.txt`,
        "git add -A",
        `git commit -q -F - <<'MSG'\n${s.commit}\nMSG`,
      ];
      if (s.tag) lines.push(`git tag ${s.tag}`);
      return lines.join("\n");
    })
    .join("\n");
  // One Store commit per tag, each holding repository.yaml and a config.yaml
  // with that version, chained like the ha-addon-release module's own Store commits.
  const store = storeTags
    .map((tag) =>
      `t=$(mktemp -d); mkdir -p "$t/${ADDON}"; cp repository.yaml "$t/"
printf 'name: "My Add-on"\\nversion: "%s"\\n' "${
        tag.replace(/^v/, "")
      }" > "$t/${ADDON}/config.yaml"
tree=$(cd "$t" && GIT_INDEX_FILE="$t.idx" git --git-dir=/repo/.git --work-tree="$t" add -A . && GIT_INDEX_FILE="$t.idx" git --git-dir=/repo/.git write-tree)
parent=$(git rev-parse -q --verify refs/remotes/origin/store || true)
commit=$(git commit-tree "$tree" \${parent:+-p "$parent"} -m "release: ${tag}")
git update-ref refs/remotes/origin/store "$commit"`
    )
    .join("\n");
  const checkout = published.checkout
    ? `git checkout -q --detach ${published.checkout}`
    : "";
  const script = [history, store, checkout].join("\n");

  return dag
    .container()
    .from(GIT_IMAGE)
    .withWorkdir("/repo")
    .withNewFile(
      "/repo/repository.yaml",
      "name: My Add-ons\nmaintainer: Someone <someone@example.com>\n",
    )
    .withNewFile("/repo/README.md", "# My Add-ons repository\n")
    .withNewFile(
      `/repo/${ADDON}/config.yaml`,
      [
        `name: "My Add-on"`,
        `version: "dev"`,
        `slug: "${ADDON}"`,
        `image: "ghcr.io/example/${ADDON}-{arch}"`,
        `description: "An add-on used in tests."`,
        ``,
        `arch:`,
        ...arch.map((a) => `  - ${a}`),
        ``,
        `startup: application`,
        ``,
      ].join("\n"),
    )
    .withNewFile(`/repo/${ADDON}/Dockerfile`, "FROM scratch\n")
    .withNewFile(`/repo/${ADDON}/run.sh`, "#!/bin/sh\n")
    .withNewFile(`/repo/${ADDON}/src/main.ts`, "console.log('hi');\n")
    .withNewFile(`/repo/${ADDON}/DOCS.md`, "# Docs\n")
    .withNewFile(`/repo/${ADDON}/icon.png`, "not really a png\n")
    .with((c) =>
      contents.flake
        ? c.withNewFile("/repo/flake.nix", contents.flake)
          .withNewFile("/repo/flake.lock", FLAKE_LOCK)
        : c
    )
    .withExec(["git", "init", "-q", "-b", "master"])
    .withExec(["git", "config", "user.email", "test@example.com"])
    .withExec(["git", "config", "user.name", "Test"])
    .withExec(["sh", "-ec", script])
    .directory("/repo");
}

function includes(text: string, expected: string) {
  assert.ok(
    text.includes(expected),
    `expected ${JSON.stringify(text)} to include ${JSON.stringify(expected)}`,
  );
}

function excludes(text: string, unexpected: string) {
  assert.ok(
    !text.includes(unexpected),
    `expected ${JSON.stringify(text)} not to include ${JSON.stringify(unexpected)}`,
  );
}

function plan(
  steps: Step[],
  published: Published = {},
  contents: RepoContents = {},
): Plan {
  const { releases } = published;
  return dag.haAddonRelease().plan(
    repo(steps, published, contents),
    ADDON,
    releases ? { releases } : {},
  );
}

const FIX_SINCE_TAG: Step[] = [
  { commit: "feat: first feature", tag: "v0.1.0" },
  { commit: "fix: a bug" },
];

const DOCS_SINCE_TAG: Step[] = [
  { commit: "feat: first feature", tag: "v0.1.0" },
  { commit: "docs: explain things" },
];

function nixRelease(contents: RepoContents): { plan: Plan; source: Directory } {
  return {
    plan: plan(FIX_SINCE_TAG, {}, contents),
    source: repo(FIX_SINCE_TAG, {}, contents),
  };
}

async function manifestDigest(image: Container): Promise<string> {
  const index = await dag
    .container()
    .from(GIT_IMAGE)
    .withMountedFile("/image.tar", image.asTarball())
    .withExec(["tar", "-xOf", "/image.tar", "index.json"])
    .stdout();
  return (JSON.parse(index) as { manifests: { digest: string }[] })
    .manifests[0].digest;
}

async function storeFileList(p: Plan): Promise<string[]> {
  return (await (await p.store()).glob("**/*"))
    .filter((f) => !f.endsWith("/"))
    .sort();
}

@object()
export class Tests {
  /** Run every test; fails listing each failing test. */
  @func()
  async all(): Promise<string> {
    const tests: [string, () => Promise<string>][] = [
      ["noTagsPlansFirstRelease", () => this.noTagsPlansFirstRelease()],
      [
        "nonReleasingCommitsPlanNoRelease",
        () => this.nonReleasingCommitsPlanNoRelease(),
      ],
      ["otherTypesAloneDoNotRelease", () => this.otherTypesAloneDoNotRelease()],
      [
        "changelogListsOnlyUserFacingChanges",
        () => this.changelogListsOnlyUserFacingChanges(),
      ],
      [
        "breakingChangeOfAnyTypeBumpsMinor",
        () => this.breakingChangeOfAnyTypeBumpsMinor(),
      ],
      ["fixBumpsPatch", () => this.fixBumpsPatch()],
      ["featBumpsMinor", () => this.featBumpsMinor()],
      [
        "breakingChangeOnZeroBumpsMinor",
        () => this.breakingChangeOnZeroBumpsMinor(),
      ],
      ["releaseAsFooterSetsVersion", () => this.releaseAsFooterSetsVersion()],
      [
        "imagesAndBuildArgumentUseTheVersion",
        () => this.imagesAndBuildArgumentUseTheVersion(),
      ],
      [
        "storeHoldsOnlyWhatHomeAssistantReads",
        () => this.storeHoldsOnlyWhatHomeAssistantReads(),
      ],
      [
        "latestTagWithoutStoreCommitBringsStoreUpToDate",
        () => this.latestTagWithoutStoreCommitBringsStoreUpToDate(),
      ],
      [
        "latestTagWithoutGithubReleaseCreatesOnlyTheRelease",
        () => this.latestTagWithoutGithubReleaseCreatesOnlyTheRelease(),
      ],
      [
        "upToDateWithoutBumpingCommitsPlansNoRelease",
        () => this.upToDateWithoutBumpingCommitsPlansNoRelease(),
      ],
      [
        "bumpingCommitsReleaseWhileStoreIsBehind",
        () => this.bumpingCommitsReleaseWhileStoreIsBehind(),
      ],
      [
        "releaseUpToDateCreatesNoEarlierGithubRelease",
        () => this.releaseUpToDateCreatesNoEarlierGithubRelease(),
      ],
      [
        "olderCheckoutNeverRollsStoreBack",
        () => this.olderCheckoutNeverRollsStoreBack(),
      ],
      [
        "releaseAsAtOrBelowExistingTagDoesNotRelease",
        () => this.releaseAsAtOrBelowExistingTagDoesNotRelease(),
      ],
      [
        "rerunAfterNewerTagNeverReleasesItsVersionAgain",
        () => this.rerunAfterNewerTagNeverReleasesItsVersionAgain(),
      ],
      [
        "nixImageCarriesTheBuildVersion",
        () => this.nixImageCarriesTheBuildVersion(),
      ],
      [
        "nixImageOfPlanWithoutReleaseHasNoVersionLabel",
        () => this.nixImageOfPlanWithoutReleaseHasNoVersionLabel(),
      ],
      [
        "nixImagesBuildEveryArchitecture",
        () => this.nixImagesBuildEveryArchitecture(),
      ],
      [
        "nixImagesFailOnArchitectureWithoutNixSystem",
        () => this.nixImagesFailOnArchitectureWithoutNixSystem(),
      ],
      [
        "nixImagesFailWithoutAddonImageOutput",
        () => this.nixImagesFailWithoutAddonImageOutput(),
      ],
      ["nixImagesAreReproducible", () => this.nixImagesAreReproducible()],
      [
        "nixImageRebuildFailsWhenTheOutputDiffers",
        () => this.nixImageRebuildFailsWhenTheOutputDiffers(),
      ],
      [
        "nixImagesArePublishedOnlyOnRelease",
        () => this.nixImagesArePublishedOnlyOnRelease(),
      ],
    ];
    const results = await Promise.allSettled(tests.map(([, t]) => t()));
    const lines = results.map((r, i) =>
      r.status === "fulfilled"
        ? `ok   ${tests[i][0]}`
        : `FAIL ${tests[i][0]}: ${r.reason?.message ?? r.reason}`
    );
    const report = lines.join("\n");
    if (results.some((r) => r.status === "rejected")) throw new Error(report);
    return `${report}\n${tests.length} passed`;
  }

  /** With no tags, the first Release is v0.1.0 and its changelog covers all history. */
  @func()
  async noTagsPlansFirstRelease(): Promise<string> {
    const p = plan([
      { commit: "chore: initial commit" },
      { commit: "feat: first feature" },
      { commit: "fix: first fix" },
    ]);
    assert.equal(await p.kind(), "release");
    assert.equal(await p.version(), "0.1.0");
    assert.equal(await p.tag(), "v0.1.0");
    const notes = await p.notes();
    includes(notes, "- First feature");
    includes(notes, "- First fix");
    return "ok";
  }

  /** Only docs, ci, chore, test and refactor commits since the last tag: no Release. */
  @func()
  async nonReleasingCommitsPlanNoRelease(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "docs: explain things" },
      { commit: "ci: run checks" },
      { commit: "chore: tidy up" },
      { commit: "test: cover things" },
      { commit: "refactor: move code" },
    ]);
    assert.equal(await p.kind(), "none");
    assert.equal(await p.version(), "");
    return "ok";
  }

  /**
   * A run that tagged v0.2.0 and then failed left no Store commit and no
   * GitHub Release for it: bring the Store up to date with v0.2.0, the file
   * set as of that tag, without a new version, tag or images.
   */
  @func()
  async latestTagWithoutStoreCommitBringsStoreUpToDate(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "feat: second feature", tag: "v0.2.0" },
      { commit: "docs: explain the second feature" },
    ], { store: ["v0.1.0"], releases: ["v0.1.0"] });
    assert.equal(await p.kind(), "catch-up");
    assert.equal(await p.version(), "0.2.0");
    assert.equal(await p.tag(), "v0.2.0");
    assert.equal(await p.needsStoreCommit(), true);
    assert.equal(await p.needsGithubRelease(), true);
    assert.deepEqual(await p.images(), []);
    assert.equal(await p.buildVersion(), "");

    const notes = await p.notes();
    includes(notes, "- Second feature");
    assert.ok(!notes.includes("First feature"), "notes cover only v0.2.0");

    assert.deepEqual(await storeFileList(p), [
      "myaddon/CHANGELOG.md",
      "myaddon/DOCS.md",
      "myaddon/config.yaml",
      "myaddon/icon.png",
      "repository.yaml",
    ]);
    const store = await p.store();
    includes(
      await store.file("myaddon/config.yaml").contents(),
      `version: "0.2.0"\n`,
    );
    const changelog = await store.file("myaddon/CHANGELOG.md").contents();
    includes(changelog, "## [0.2.0]");
    includes(changelog, "## [0.1.0]");
    assert.ok(!changelog.includes("Unreleased"), "changelog stops at v0.2.0");
    return "ok";
  }

  /**
   * A run that tagged v0.2.0 and appended its Store commit, then failed:
   * bring the Store up to date by creating only the GitHub Release.
   */
  @func()
  async latestTagWithoutGithubReleaseCreatesOnlyTheRelease(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "fix: a bug", tag: "v0.1.1" },
    ], { releases: ["v0.1.0"] });
    assert.equal(await p.kind(), "catch-up");
    assert.equal(await p.tag(), "v0.1.1");
    assert.equal(await p.needsStoreCommit(), false);
    assert.equal(await p.needsGithubRelease(), true);
    includes(await p.notes(), "- A bug");
    assert.deepEqual(await storeFileList(p), []);
    assert.deepEqual(await p.images(), []);
    return "ok";
  }

  /**
   * The latest tag has its Store commit and GitHub Release, and nothing
   * since bumps the version: no Release.
   */
  @func()
  async upToDateWithoutBumpingCommitsPlansNoRelease(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "fix: a bug", tag: "v0.1.1" },
      { commit: "docs: explain the fix" },
    ], { store: ["v0.1.0", "v0.1.1"], releases: ["v0.1.0", "v0.1.1"] });
    assert.equal(await p.kind(), "none");
    assert.equal(await p.needsStoreCommit(), false);
    assert.equal(await p.needsGithubRelease(), false);
    return "ok";
  }

  /**
   * Version-bumping commits are not held back while the Store and GitHub
   * Releases are behind the latest tag: the run releases the new version,
   * whose Store commit supersedes the stale Store (the Store is cumulative),
   * and also creates the latest tag's missing GitHub Release.
   */
  @func()
  async bumpingCommitsReleaseWhileStoreIsBehind(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "feat: second feature" },
    ], { store: [], releases: [] });
    assert.equal(await p.kind(), "release");
    assert.equal(await p.version(), "0.2.0");
    assert.equal(await p.needsStoreCommit(), true);
    assert.equal(await p.needsGithubRelease(), true);
    const notes = await p.notes();
    includes(notes, "- Second feature");
    assert.ok(!notes.includes("First feature"), "notes cover only v0.2.0");

    const store = await p.store();
    includes(
      await store.file("myaddon/config.yaml").contents(),
      `version: "0.2.0"\n`,
    );
    const changelog = await store.file("myaddon/CHANGELOG.md").contents();
    includes(changelog, "## [0.2.0]");
    includes(changelog, "## [0.1.0]");

    const earlier = await p.earlierGithubReleases();
    assert.equal(earlier.length, 1);
    assert.equal(await earlier[0].tag(), "v0.1.0");
    const earlierNotes = await earlier[0].notes();
    includes(earlierNotes, "- First feature");
    assert.ok(!earlierNotes.includes("Second feature"), "notes stop at v0.1.0");

    const json = JSON.parse(await p.json());
    assert.deepEqual(
      json.earlierGithubReleases.map((r: { tag: string }) => r.tag),
      ["v0.1.0"],
    );
    return "ok";
  }

  /**
   * A new Release with the Store and GitHub Releases up to date creates no
   * earlier GitHub Release.
   */
  @func()
  async releaseUpToDateCreatesNoEarlierGithubRelease(): Promise<string> {
    const p = plan(FIX_SINCE_TAG, { releases: ["v0.1.0"] });
    assert.equal(await p.kind(), "release");
    assert.deepEqual(await p.earlierGithubReleases(), []);
    return "ok";
  }

  /**
   * Rerunning an older run after a newer Release never rolls the Store
   * back: a Store ahead of the checked-out commit's latest tag is up to date.
   */
  @func()
  async olderCheckoutNeverRollsStoreBack(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "feat: second feature", tag: "v0.2.0" },
    ], { checkout: "v0.1.0", releases: ["v0.1.0", "v0.2.0"] });
    assert.equal(await p.kind(), "none");
    return "ok";
  }

  /**
   * A run for a `feat` failed before tagging, a later run released v0.2.0,
   * then the first run is rerun. Its commit reaches only v0.1.0, so its own
   * history says "release 0.2.0", but v0.2.0 is tagged and its images must
   * never be overwritten: the plan looks at every tag and releases nothing.
   * If v0.2.0 is behind in the Store, it brings the Store up to date instead.
   */
  @func()
  async rerunAfterNewerTagNeverReleasesItsVersionAgain(): Promise<string> {
    const steps = [
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "feat: second feature" },
      { commit: "fix: a bug", tag: "v0.2.0" },
    ];
    const upToDate = plan(steps, {
      checkout: "HEAD~1",
      releases: ["v0.1.0", "v0.2.0"],
    });
    assert.equal(await upToDate.kind(), "none");
    assert.deepEqual(await upToDate.images(), []);

    const behind = plan(steps, {
      checkout: "HEAD~1",
      store: ["v0.1.0"],
      releases: ["v0.1.0"],
    });
    assert.equal(await behind.kind(), "catch-up");
    assert.equal(await behind.tag(), "v0.2.0");
    assert.deepEqual(await behind.images(), []);
    includes(await behind.notes(), "- A bug");
    return "ok";
  }

  /** A `fix` since the last tag bumps the patch version. */
  @func()
  async fixBumpsPatch(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.3.1" },
      { commit: "fix: a bug" },
      { commit: "docs: explain the fix" },
    ]);
    assert.equal(await p.kind(), "release");
    assert.equal(await p.version(), "0.3.2");
    assert.equal(await p.tag(), "v0.3.2");
    return "ok";
  }

  /** A `feat` since the last tag bumps the minor version. */
  @func()
  async featBumpsMinor(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.3.1" },
      { commit: "fix: a bug" },
      { commit: "feat: another feature" },
    ]);
    assert.equal(await p.version(), "0.4.0");
    return "ok";
  }

  /**
   * A breaking change on 0.x bumps the minor version, whether it is marked
   * with `!` or a `BREAKING CHANGE` footer, and the changelog marks it.
   */
  @func()
  async breakingChangeOnZeroBumpsMinor(): Promise<string> {
    const bang = plan([
      { commit: "feat: first feature", tag: "v0.3.1" },
      { commit: "fix(sdk)!: rename the client" },
    ]);
    assert.equal(await bang.version(), "0.4.0");
    includes(await bang.notes(), "**BREAKING:** **sdk:** Rename the client");

    const footer = plan([
      { commit: "feat: first feature", tag: "v0.3.1" },
      {
        commit:
          "refactor: drop the old helper\n\nBREAKING CHANGE: use the new helper",
      },
    ]);
    assert.equal(await footer.version(), "0.4.0");
    includes(
      await footer.notes(),
      "**BREAKING:** Drop the old helper (use the new helper)",
    );
    return "ok";
  }

  /** A `Release-As: x.y.z` footer sets the version exactly. */
  @func()
  async releaseAsFooterSetsVersion(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.3.1" },
      { commit: "feat: a feature" },
      { commit: "chore: release 1.0.0\n\nRelease-As: 1.0.0" },
    ]);
    assert.equal(await p.kind(), "release");
    assert.equal(await p.version(), "1.0.0");
    assert.equal(await p.tag(), "v1.0.0");
    includes(await p.notes(), "- A feature");
    return "ok";
  }

  /**
   * A `Release-As:` footer naming a version that is already tagged, or a
   * lower one, never releases: that would overwrite or go back from tagged
   * images. A newer `Release-As:` footer (or no footer) releases again.
   */
  @func()
  async releaseAsAtOrBelowExistingTagDoesNotRelease(): Promise<string> {
    for (const releaseAs of ["0.3.1", "0.2.0"]) {
      const p = plan([
        { commit: "feat: first feature", tag: "v0.3.1" },
        { commit: "feat: a feature" },
        { commit: `chore: release ${releaseAs}\n\nRelease-As: ${releaseAs}` },
      ]);
      assert.equal(await p.kind(), "none", `Release-As: ${releaseAs}`);
      assert.deepEqual(await p.images(), [], `Release-As: ${releaseAs}`);
    }
    return "ok";
  }

  /**
   * One image per architecture in the add-on's config, named by its `image:`
   * key and tagged X.Y.Z; the version build argument equals X.Y.Z.
   */
  @func()
  async imagesAndBuildArgumentUseTheVersion(): Promise<string> {
    const p = plan(FIX_SINCE_TAG);
    const images = await Promise.all(
      (await p.images()).map(async (i) => [await i.arch(), await i.ref()]),
    );
    assert.deepEqual(images, [
      ["amd64", "ghcr.io/example/myaddon-amd64:0.1.1"],
      ["aarch64", "ghcr.io/example/myaddon-aarch64:0.1.1"],
    ]);
    assert.equal(await p.buildVersion(), "0.1.1");
    return "ok";
  }

  /**
   * The Store holds exactly what Home Assistant reads: repository metadata,
   * `config.yaml` with the real version and the `image:` key, the cumulative
   * changelog, and the add-on's docs and icon. No source, no Dockerfile.
   */
  @func()
  async storeHoldsOnlyWhatHomeAssistantReads(): Promise<string> {
    const p = plan(FIX_SINCE_TAG);
    const store = await p.store();
    const files = (await store.glob("**/*"))
      .filter((f) => !f.endsWith("/"))
      .sort();
    assert.deepEqual(files, [
      "myaddon/CHANGELOG.md",
      "myaddon/DOCS.md",
      "myaddon/config.yaml",
      "myaddon/icon.png",
      "repository.yaml",
    ]);

    const config = await store.file("myaddon/config.yaml").contents();
    includes(config, `version: "0.1.1"\n`);
    includes(config, `image: "ghcr.io/example/myaddon-{arch}"\n`);
    assert.ok(!config.includes("dev"), "config.yaml still says dev");

    const changelog = await store.file("myaddon/CHANGELOG.md").contents();
    includes(changelog, "## [0.1.1]");
    includes(changelog, "- A bug");
    includes(changelog, "## [0.1.0]");
    includes(changelog, "- First feature");
    return "ok";
  }

  /**
   * Only feat, fix, breaking changes and Release-As bump the version:
   * `build` or `perf` commits alone wait for the next Release.
   */
  @func()
  async otherTypesAloneDoNotRelease(): Promise<string> {
    const build = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "build: bump the base image" },
    ]);
    assert.equal(await build.kind(), "none");

    const perf = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "perf: faster startup" },
    ]);
    assert.equal(await perf.kind(), "none");
    return "ok";
  }

  /** A breaking change of any type, e.g. `build!:`, bumps the minor version on 0.x. */
  @func()
  async breakingChangeOfAnyTypeBumpsMinor(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "build!: require a newer Home Assistant" },
    ]);
    assert.equal(await p.kind(), "release");
    assert.equal(await p.version(), "0.2.0");
    includes(await p.notes(), "**BREAKING:** Require a newer Home Assistant");
    return "ok";
  }

  /**
   * The changelog lists only what users notice: breaking changes, features,
   * bug fixes and performance. Other types (e.g. `build`, `style`) are left
   * out, unless they are breaking.
   */
  @func()
  async changelogListsOnlyUserFacingChanges(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "feat: a feature" },
      { commit: "fix: a bug" },
      { commit: "perf: faster startup" },
      { commit: "build(addon): pin a package" },
      { commit: "style: reformat" },
      { commit: "revert: undo an experiment" },
    ]);
    assert.equal(await p.kind(), "release");
    const notes = await p.notes();
    const changelog = await (await p.store()).file("myaddon/CHANGELOG.md")
      .contents();
    for (const text of [notes, changelog]) {
      includes(text, "- A feature");
      includes(text, "- A bug");
      includes(text, "- Faster startup");
      excludes(text, "Pin a package");
      excludes(text, "Reformat");
      excludes(text, "Undo an experiment");
      excludes(text, "Other changes");
    }
    return "ok";
  }

  /**
   * `buildNixImages` builds the flake's `addon-image` for an architecture's
   * platform, keeps the image's own labels and adds `io.hass.version` with
   * the plan's build version.
   */
  @func()
  async nixImageCarriesTheBuildVersion(): Promise<string> {
    const { plan, source } = nixRelease({
      arch: ["amd64"],
      flake: flake({ "addon-image": ADDON_IMAGE }),
    });
    const [image] = await plan.buildNixImages(source, ADDON);
    assert.equal(await image.platform(), "linux/amd64");
    assert.equal(await image.label("io.hass.version"), "0.1.1");
    assert.equal(await image.label("io.hass.type"), "addon");
    return "ok";
  }

  /**
   * A plan with no Release has no build version, so `buildNixImages` adds
   * no `io.hass.version` label, as a pull request check builds such plans.
   */
  @func()
  async nixImageOfPlanWithoutReleaseHasNoVersionLabel(): Promise<string> {
    const contents = {
      arch: ["amd64"],
      flake: flake({ "addon-image": ADDON_IMAGE }),
    };
    const p = plan(DOCS_SINCE_TAG, {}, contents);
    assert.equal(await p.kind(), "none");
    const [image] = await p.buildNixImages(
      repo(DOCS_SINCE_TAG, {}, contents),
      ADDON,
    );
    const labels = await Promise.all(
      (await image.labels()).map((label) => label.name()),
    );
    assert.ok(labels.includes("io.hass.type"), "keeps the image's labels");
    excludes(labels.join("\n"), "io.hass.version");
    return "ok";
  }

  /**
   * `buildNixImages` builds one image per architecture in `config.yaml`, in
   * its order, `aarch64` for `linux/arm64` under emulation.
   */
  @func()
  async nixImagesBuildEveryArchitecture(): Promise<string> {
    const { plan, source } = nixRelease({
      flake: flake({ "addon-image": ADDON_IMAGE }),
    });
    const images = await plan.buildNixImages(source, ADDON);
    const built = await Promise.all(images.map(async (image) => [
      await image.platform(),
      await image.label("io.hass.version"),
    ]));
    assert.deepEqual(built, [
      ["linux/amd64", "0.1.1"],
      ["linux/arm64", "0.1.1"],
    ]);
    return "ok";
  }

  /**
   * An architecture with no Nix system fails `buildNixImages`, naming the
   * architecture.
   */
  @func()
  async nixImagesFailOnArchitectureWithoutNixSystem(): Promise<string> {
    const { plan, source } = nixRelease({
      arch: ["amd64", "armv7"],
      flake: flake({ "addon-image": ADDON_IMAGE }),
    });
    await assert.rejects(
      plan.buildNixImages(source, ADDON),
      (e: Error) => {
        includes(e.message, `no Nix system for architecture "armv7"`);
        return true;
      },
    );
    return "ok";
  }

  /** A flake without `addon-image` fails `buildNixImages`, naming the output. */
  @func()
  async nixImagesFailWithoutAddonImageOutput(): Promise<string> {
    const { plan, source } = nixRelease({
      arch: ["amd64"],
      flake: flake({ "other-image": ADDON_IMAGE }),
    });
    await assert.rejects(
      plan.buildNixImages(source, ADDON),
      (e: Error) => {
        includes(
          e.message,
          "the flake has no packages.x86_64-linux.addon-image output",
        );
        return true;
      },
    );
    return "ok";
  }

  /**
   * Building the same commit twice on the same engine gives the same image
   * digests. The image holds the add-on's source, and the second build
   * really rebuilds it and fails if the result differs from the first.
   */
  @func()
  async nixImagesAreReproducible(): Promise<string> {
    const { plan, source } = nixRelease({
      arch: ["amd64"],
      flake: flake({ "addon-image": ADDON_IMAGE }),
    });
    const [first] = await plan.buildNixImages(source, ADDON);
    assert.equal(
      await first.file("/app/src/main.ts").contents(),
      "console.log('hi');\n",
    );
    const [second] = await plan.buildNixImages(source, ADDON, {
      rebuild: true,
    });
    const digest = await manifestDigest(first);
    assert.match(digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(await manifestDigest(second), digest);
    return "ok";
  }

  /**
   * A rebuild really builds the image again: an output that differs on
   * every build fails it, naming the output.
   */
  @func()
  async nixImageRebuildFailsWhenTheOutputDiffers(): Promise<string> {
    const { plan, source } = nixRelease({
      arch: ["amd64"],
      flake: flake({
        "addon-image": `pkgs.runCommand "image.tar.gz" { } "date +%s%N > $out"`,
      }),
    });
    await plan.buildNixImages(source, ADDON);
    await assert.rejects(
      plan.buildNixImages(source, ADDON, { rebuild: true }),
      (e: Error) => {
        includes(e.message, "packages.x86_64-linux.addon-image");
        includes(e.message, "may not be deterministic");
        return true;
      },
    );
    return "ok";
  }

  /**
   * `publishNixImages` pushes nothing, and builds nothing, unless the plan
   * is a `release`: a `catch-up` reuses the images pushed for its tag.
   */
  @func()
  async nixImagesArePublishedOnlyOnRelease(): Promise<string> {
    const contents = { flake: flake({ "addon-image": ADDON_IMAGE }) };
    const password = dag.setSecret("registry-password", "not-a-token");
    for (
      const [kind, published] of [
        ["none", {}],
        ["catch-up", { store: [] }],
      ] as const
    ) {
      const source = repo(DOCS_SINCE_TAG, published, contents);
      const p = plan(DOCS_SINCE_TAG, published, contents);
      assert.equal(await p.kind(), kind);
      assert.deepEqual(
        await p.publishNixImages(source, "someone", password),
        [],
        kind,
      );
    }
    return "ok";
  }
}
