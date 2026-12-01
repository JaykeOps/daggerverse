/**
 * Tests for the release module's plan function.
 *
 * Each test builds a throwaway git repository inside a container, calls
 * `plan` on it and checks only the returned plan.
 *
 * Run every test with `dagger -m release/tests call all`, or a single one
 * with e.g. `dagger -m release/tests call no-tags-plans-first-release`.
 */
import { dag, Directory, func, object } from "@dagger.io/dagger";
import type { ReleasePlan } from "@dagger.io/dagger";
import assert from "node:assert/strict";

const GIT_IMAGE = "alpine/git:v2.54.1";
const ADDON = "myaddon";

/** A commit in a throwaway repository: a message and optionally a tag. */
type Step = { commit: string; tag?: string };

/**
 * Build a git repository shaped like a Home Assistant add-on repository:
 * repository metadata at the root and the add-on (config, Dockerfile,
 * source, docs and icon) in its own directory. Each step makes one commit.
 */
function repo(steps: Step[]): Directory {
  const script = steps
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
        `  - amd64`,
        `  - aarch64`,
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

function plan(steps: Step[]): ReleasePlan {
  return dag.release().plan(repo(steps), ADDON);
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
   * One image per architecture in the add-on's config, named by its `image:`
   * key and tagged X.Y.Z; the version build argument equals X.Y.Z.
   */
  @func()
  async imagesAndBuildArgumentUseTheVersion(): Promise<string> {
    const p = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "fix: a bug" },
    ]);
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
    const p = plan([
      { commit: "feat: first feature", tag: "v0.1.0" },
      { commit: "fix: a bug" },
    ]);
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
}
