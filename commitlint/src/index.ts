/**
 * This module holds a collection of Deno based commitlint functions that validate conventional commits.
 * 
 * This module validates commit messages with @commitlint/cli and
 * @commitlint/config-conventional using deno instead of node.
 */
import {
  argument,
  dag,
  Directory,
  File,
  func,
  object,
} from "@dagger.io/dagger";


@object()
export class Commitlint {
  private lint(config: File) {
    return dag
      .container()
      .from("denoland/deno:alpine-2.7.14")
      .withWorkdir("/work")
      .withEnvVariable("HOME", "/work")
      .withEnvVariable("DENO_DIR", "/work/.deno")
      .withEnvVariable("npm_config_cache", "/work/.npm")
      .withEnvVariable("NPM_CONFIG_CACHE", "/work/.npm")
      .withFile("/work/commitlint.config.mjs", config)
      .withNewFile(
        "/work/deno.json",
        JSON.stringify(
          {
            nodeModulesDir: "auto",
            imports: {
              "@commitlint/cli": "npm:@commitlint/cli@21.0.1",
              "@commitlint/config-conventional":
                "npm:@commitlint/config-conventional@21.0.0",
            },
          },
          null,
          2,
        ),
      )
      .withExec(["mkdir", "-p", "/work/.deno", "/work/.npm"])
      .withExec([
        "deno",
        "install",
        "--allow-scripts=npm:@commitlint/cli,npm:@commitlint/config-conventional",
      ]);
  }

  /**
   * Lint a single commit message.
   *
   * @param message Commit message to validate.
   * @param config Commitlint configuration file path. Defaults to commitlint.config.mjs in the module root.
   */
  @func()
  async lintMessage(
    message: string,
    @argument({ defaultPath: "commitlint.config.mjs" }) config: File,
  ) {
    return await this.lint(config).withExec(
      [
        "deno",
        "x",
        "--allow-read=/work",
        "--allow-env",
        "--allow-sys=homedir,uid",
        "@commitlint/cli",
        "--config",
        "/work/commitlint.config.mjs",
      ],
      {
        stdin: `${message}\n`,
      },
    )
      .stdout();
  }

  /**
   * Lint commit messages in a Git revision range.
   *
   * Use this in pull-request CI when every commit that will land on the
   * target branch must follow Conventional Commits.
   *
   * @param source Git repository directory to lint.
   * @param from Start revision for commitlint's --from option.
   * @param to End revision for commitlint's --to option.
   * @param config Commitlint configuration file path. Defaults to commitlint.config.mjs in the module root.
   */
  @func()
  async lintRange(
    source: Directory,
    from: string,
    to: string,
    @argument({ defaultPath: "commitlint.config.mjs" }) config: File,
  ): Promise<string> {
    return await this.lint(config)
      .withExec(["apk", "add", "--no-cache", "git"])
      .withDirectory("/work/repo", source)
      .withExec([
        "deno",
        "x",
        "--allow-read=/work",
        "--allow-env",
        "--allow-sys=homedir,uid",
        "--allow-run=git",
        "@commitlint/cli",
        "--config",
        "/work/commitlint.config.mjs",
        "--cwd",
        "/work/repo",
        "--from",
        from,
        "--to",
        to,
      ])
      .stdout();
  }

  /**
 * Lint commit messages that are unique to the current branch.
 *
 * This compares `HEAD` against a base revision, computes the merge-base,
 * and lints every commit from that merge-base to `HEAD`. By default, the
 * base is `origin/master`.
 *
 * Use this when you want to validate all new commits on a feature branch
 * before merging, while ignoring commits that already exist on the target
 * branch. This is useful for projects that keep semantic commit history and
 * use automated release/changelog generation.
 *
 * Common use cases:
 *
 * - Local validation before opening a pull request.
 * - Pull-request CI where every commit in the branch must follow
 *   Conventional Commits.
 * - Rebase-merge workflows where individual commits will land on the
 *   target branch.
 *
 * Example: lint commits on the current branch that are not on origin/master:
 *
 * ```bash
 * git fetch origin master
 *
 * dagger -m github.com/JaykeOps/daggerverse/commitlint@<version> call lint-diff \
 *   --source=. \
 *   --base=origin/master
 * ```
 *
 * Example with origin/main:
 *
 * ```bash
 * git fetch origin main
 *
 * dagger -m github.com/JaykeOps/daggerverse/commitlint@<version>  call lint-diff \
 *   --source=. \
 *   --base=origin/main
 * ```
 *
 * In GitHub Actions, use `fetch-depth: 0` so the merge-base can be resolved:
 *
 * ```yaml
 * - uses: actions/checkout@v4
 *   with:
 *     fetch-depth: 0
 *
 * - name: Lint branch commits
 *   run: >
 *     dagger -m github.com/JaykeOps/daggerverse/commitlint@<version>  call lint-diff
 *     --source=.
 *     --base=origin/master
 * ```
 *
 * @param source Git repository directory to lint. It must include enough Git history to resolve the base revision.
 * @param base Base branch or revision to compare against. Defaults to `origin/master`.
 * @param config Commitlint configuration file path. Defaults to `commitlint.config.mjs` in the module root.
 */
  @func()
  async lintDiff(
    source: Directory,
    base = "origin/master",
    @argument({ defaultPath: "commitlint.config.mjs" }) config: File,
  ): Promise<string> {
    const repo = this.lint(config)
      .withExec(["apk", "add", "--no-cache", "git"])
      .withDirectory("/work/repo", source)
      .withWorkdir("/work/repo");

    const baseCommit = await repo
      .withExec(["git", "merge-base", base, "HEAD"])
      .stdout();
    const mergeBase = baseCommit.trim();

    return await repo
      .withExec([
        "deno",
        "x",
        "--allow-read=/work",
        "--allow-env",
        "--allow-sys=homedir,uid",
        "--allow-run=git",
        "@commitlint/cli",
        "--config",
        "/work/commitlint.config.mjs",
        "--cwd",
        "/work/repo",
        "--from",
        mergeBase,
        "--to",
        "HEAD",
      ])
      .stdout();
  }
}
