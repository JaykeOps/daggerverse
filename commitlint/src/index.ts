import { argument, dag, Directory, File, func, object } from "@dagger.io/dagger";

@object()
export class CommitLint {
  private lint(commitLintConfig: File) {
    return dag
      .container()
      .from("denoland/deno:alpine-2.7.14")
      .withWorkdir("/work")
      .withEnvVariable("HOME", "/work")
      .withEnvVariable("DENO_DIR", "/work/.deno")
      .withEnvVariable("npm_config_cache", "/work/.npm")
      .withEnvVariable("NPM_CONFIG_CACHE", "/work/.npm")
      .withFile("/work/commitlint.config.mjs", commitLintConfig)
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

  @func()
  async lintMessage(
    message: string,
    @argument({ defaultPath: "commitlint.config.mjs" }) commitLintConfig: File,
  ) {
    return await this.lint(commitLintConfig).withExec(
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
}
