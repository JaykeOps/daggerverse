# ha-addon-release

Plans the next **Release** of a Home Assistant add-on from Conventional Commits, using
[git-cliff](https://git-cliff.org) (`orhunp/git-cliff:2.14.2`, pinned by digest), and publishes it. Planning
publishes nothing; the apply functions carry out a plan.

## Plan

```bash
dagger -m github.com/JaykeOps/daggerverse/ha-addon-release@<version> call \
  plan --source=. --addon=typehass json
```

`--source` must include `.git` with full history, tags and the `store` branch, as
`origin/store` or `store` (in GitHub Actions, `fetch-depth: 0` fetches all of them).
`--addon` is the directory that holds the add-on's `config.yaml`. `--releases` lists the
tags that have a GitHub Release, e.g. `--releases="$(gh release list --json tagName
--jq '.[].tagName' --limit 1000 | paste -sd, -)"`; an empty value means none. Left out,
every tag is assumed to have one, which is what the images job wants (see below).

The plan's `kind` is one of:

- `none`: nothing since the last `vX.Y.Z` tag bumps the version, and the Store and
  GitHub Releases are up to date with it.
- `release`: the `version` (`X.Y.Z`), `tag` (`vX.Y.Z`), `images` (one `arch`/`ref` per
  architecture in `config.yaml`, from its `image:` key, tagged `X.Y.Z`), `buildVersion`
  (the `BUILD_VERSION` build argument), `notes` (this Release's changelog section) and
  `store` (the Store's full file set). `needsStoreCommit` and `needsGithubRelease` are `true`.
  `earlierGithubReleases` lists the latest tag's GitHub Release (`tag`, `notes`) when it is
  missing, so this run creates it too; otherwise it is empty.
- `catch-up` (bring the Store up to date): a run tagged the latest `vX.Y.Z` and failed
  before finishing. `tag` and `version` are that tag's. `needsStoreCommit` says the Store shows
  an older version (then `store` is the file set as of the tag), `needsGithubRelease` says the
  tag has no GitHub Release (then `notes` is the tag's changelog section). No new tag, no
  `images`, empty `buildVersion`.

Consumers must switch on `kind` and fail on kinds they don't know. Read single fields with e.g. `plan ... version`, or export the Store with
`plan ... store export --path=./store`.

### Bringing the Store up to date

The "latest tag" is the highest `vX.Y.Z` tag in the repository, reachable from the
checked-out commit or not, so a rerun of an older run sees what later runs released. The
Store is up to date when `version:` in the add-on's `config.yaml` at the tip of the `store`
branch is that version or newer, so rerunning an older run never rolls the Store back.
A missing or unreadable Store `config.yaml` counts as behind.

New version-bumping commits are never held back by a Store or GitHub Release that is
behind. The plan is then a `release` of the new version: its Store commit supersedes the
stale Store, because the Store is cumulative (the full file set and the whole changelog),
and the latest tag's missing GitHub Release is in `earlierGithubReleases`. Only without
new version-bumping commits is the plan a `catch-up`.

`--releases` never changes whether a plan is a `release` or which images it has. It only
adds missing GitHub Releases: to `earlierGithubReleases` of a `release`, or as a
`catch-up` (or the `needsGithubRelease` of one) when nothing is released. So a job that leaves
it out, like an images-only job, builds exactly the images a job passing it publishes.

### Tagged versions are never released again

Once tagged, images are never overwritten. A plan is a `release` only when its version is
higher than the latest tag. Otherwise it is a `catch-up` for the latest tag if that is
behind, and `none` if not. This covers:

- a rerun of an older run after a later run released: its commits are already in that
  Release;
- a `Release-As:` footer at or below the latest tag. It never releases, and neither do
  later commits while it is the newest `Release-As:` footer since the last reachable tag.
  Merge a commit with a higher `Release-As:` to release.

### Version rules

- `fix` bumps the patch version, `feat` the minor version.
- A breaking change (`!` or a `BREAKING CHANGE` footer) bumps the minor version on 0.x
  and the major version from 1.0 on. The changelog lists it under "Breaking changes" and
  marks it **BREAKING**.
- A `Release-As: x.y.z` footer sets the version exactly.
- With no tags, the first Release is `v0.1.0` and its changelog covers all history.
- Only those (`feat`, `fix`, breaking changes and `Release-As`) cause a Release. Other
  types (`perf`, `build`, `style`, ...) wait for the next Release.
- The changelog lists only what users notice: breaking changes, Features (`feat`), Bug
  fixes (`fix`) and Performance (`perf`). Every other type (`docs`, `ci`, `chore`,
  `test`, `refactor`, `build`, `style`, `revert`, ...) is left out unless it is breaking.
  A packaging change users would notice should be a `fix`. Commits that aren't
  Conventional Commits are ignored.

### Store file set

`repository.yaml` (or `.yml`/`.json`), `<addon>/config.yaml` with `version:` set to the
Release version (`image:` is required), the cumulative `<addon>/CHANGELOG.md`, and
`<addon>/README.md`, `DOCS.md`, `icon.png` and `logo.png` if present. Nothing else: no
source code and no Dockerfile.

## Apply

The plan's apply functions carry it out. They decide nothing: every value comes from the
plan. A `none` plan publishes nothing, a `catch-up` plan pushes no tag and no images, and
an unknown `kind` fails.

```bash
# 1. Build and push one image per architecture (needs registry write access).
dagger -m github.com/JaykeOps/daggerverse/ha-addon-release@<version> call \
  plan --source=. --addon=typehass \
  publish-images --context=typehass \
    --registry-username="$GITHUB_ACTOR" --registry-password=env:GITHUB_TOKEN

# 2. Only after the images exist: tag, Store commit, GitHub Release (needs contents: write).
dagger -m github.com/JaykeOps/daggerverse/ha-addon-release@<version> call \
  plan --source=. --addon=typehass \
  publish --source=. --repository=owner/name --token=env:GITHUB_TOKEN
```

- `publish-images` builds `--context` for each of `images` (platform from its `arch`:
  `amd64` or `aarch64`; other architectures fail) with
  `BUILD_VERSION=<buildVersion>` and pushes it to its `ref`. It returns the pushed refs with
  digests.
- `publish` runs three steps in order, each also callable on its own, and creates the
  `earlierGithubReleases` just before the plan's own GitHub Release. For a `catch-up`
  plan it runs only `push-store` (if `needsStoreCommit`) and `create-github-release` (if
  `needsGithubRelease`), and `push-tag` fails.
  - `push-tag --source --remote --token`: pushes `tag` on the commit checked out in
    `--source`. It never moves a tag: pushing the same tag to the same commit again is a
    no-op, and to another commit it fails.
  - `push-store --remote --token`: appends exactly one commit to the `store` branch whose
    files are exactly `store`, creating the branch as an orphan on the first Release. The
    push is fast-forward only.
  - `create-github-release --repository --token`: creates the GitHub Release `tag` with
    `notes` as its body. The tag must already be on GitHub.

git and `gh` run in a digest-pinned Alpine container. The token is passed as a Dagger
secret and used as the HTTPS git password and `GH_TOKEN`. The apply functions are never
cached, so each call really publishes.

## Nix images

An add-on can build its images with Nix instead of a Dockerfile. Its root `flake.nix`
exposes the image as `packages.<system>.addon-image`, built with
`dockerTools.buildLayeredImage` and carrying every label except `io.hass.version`.
`config.yaml` still lists the architectures and the `image:` reference.

```bash
# Build the images without pushing them, e.g. in a pull request check.
dagger -m github.com/JaykeOps/daggerverse/ha-addon-release@<version> call \
  plan --source=. --addon=typehass \
  build-nix-images --source=. --addon=typehass

# Build and push them in a Release, in place of publish-images.
dagger -m github.com/JaykeOps/daggerverse/ha-addon-release@<version> call \
  plan --source=. --addon=typehass \
  publish-nix-images --source=. \
    --registry-username="$GITHUB_ACTOR" --registry-password=env:GITHUB_TOKEN
```

- `build-nix-images --source --addon` returns one Container per architecture in the
  add-on's `config.yaml`, in its order, and pushes nothing. For each it maps the
  architecture to a Nix system (`amd64` is `x86_64-linux`, `aarch64` is
  `aarch64-linux`; other architectures fail, naming the architecture), runs
  `nix build path:<source>#packages.<system>.addon-image` in a digest-pinned
  `nixos/nix:2.36.0` container on that architecture's platform, imports the image and
  adds the `io.hass.version` label set to `buildVersion`. A `none` or `catch-up` plan has
  no `buildVersion`, so its images get no `io.hass.version` label. A flake without the
  output fails, naming it. With `--rebuild`, each image is built again even if the engine's
  Nix store already has it, and the build fails if the result differs: a reproducibility
  check. Only the image itself is rebuilt, not the packages it is built from.
- `publish-nix-images --source --registry-username --registry-password` is to
  `build-nix-images` what `publish-images` is to a Dockerfile build: on a `release` plan it
  pushes each image to its `ref` from `images` and returns the pushed refs with digests. A
  `catch-up` or `none` plan builds and pushes nothing.

`/nix` is kept in a cache volume per Nix system, so later builds on the same engine reuse
the store. The volume is locked while a build uses it, so builds for the same system on one
engine run one at a time and never write one Nix database at once. Building the same commit
twice on the same engine gives the same image digests.

`aarch64` images are built on `linux/arm64` under emulation on an `amd64` engine. The
emulator bundled with the Dagger engine (QEMU 7.1) can't run a Nix built against glibc
2.42 or later, which fails with `getting pseudoterminal attributes: Function not
implemented`. Register a newer QEMU with the host kernel before the engine starts, e.g.
with `docker/setup-qemu-action` in GitHub Actions.

## Tests

Tests live in the `tests` Dagger module next to this one. Each test builds a throwaway
git repository (and optionally its `origin/store` branch) inside a container, calls `plan`
and checks only the returned plan.

The Nix image tests add a tiny flake to the repository and call `build-nix-images` or
`publish-nix-images` on the plan. They fetch nixpkgs and its build tools, so they need
network access, and the `aarch64` one needs the emulation described under Nix images. No
test pushes an image: the engine can't reach a registry run as a Dagger service.

```bash
dagger -m ha-addon-release/tests call all                          # every test
dagger -m ha-addon-release/tests call fix-bumps-patch              # one test
dagger -m ha-addon-release/tests functions                         # list tests
```

To add a test, add a `@func()` method to `tests/src/index.ts` that returns `"ok"` or
throws, and list it in `all`.
