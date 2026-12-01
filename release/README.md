# release

Plans the next **Release** of a Home Assistant add-on from Conventional Commits, using
[git-cliff](https://git-cliff.org) (`orhunp/git-cliff:2.14.2`). Planning publishes nothing.

## Plan

```bash
dagger -m github.com/JaykeOps/daggerverse/release@<version> call \
  plan --source=. --addon=typehass json
```

`--source` must include `.git` with full history and tags (in GitHub Actions, use
`fetch-depth: 0`). `--addon` is the directory that holds the add-on's `config.yaml`.

The plan's `kind` is one of:

- `none`: nothing since the last `vX.Y.Z` tag bumps the version.
- `release`: the `version` (`X.Y.Z`), `tag` (`vX.Y.Z`), `images` (one `arch`/`ref` per
  architecture in `config.yaml`, from its `image:` key, tagged `X.Y.Z`), `buildVersion`
  (the `BUILD_VERSION` build argument), `notes` (this Release's changelog section) and
  `store` (the Store's full file set).

More kinds will be added, so consumers must switch on `kind` and fail on kinds they don't
know. Read single fields with e.g. `plan ... version`, or export the Store with
`plan ... store export --path=./store`.

### Version rules

- `fix` bumps the patch version, `feat` the minor version.
- A breaking change (`!` or a `BREAKING CHANGE` footer) bumps the minor version on 0.x
  and the major version from 1.0 on. The changelog lists it under "Breaking changes" and
  marks it **BREAKING**.
- A `Release-As: x.y.z` footer sets the version exactly.
- With no tags, the first Release is `v0.1.0` and its changelog covers all history.
- Only those (`feat`, `fix`, breaking changes and `Release-As`) cause a Release. Other
  types (`perf`, `build`, `style`, ...) wait for the next Release, and then appear in its
  changelog under "Other changes".
- `docs`, `ci`, `chore`, `test` and `refactor` commits are left out of the changelog
  unless they are breaking. Commits that aren't Conventional Commits are ignored.

### Store file set

`repository.yaml` (or `.yml`/`.json`), `<addon>/config.yaml` with `version:` set to the
Release version (`image:` is required), the cumulative `<addon>/CHANGELOG.md`, and
`<addon>/README.md`, `DOCS.md`, `icon.png` and `logo.png` if present. Nothing else: no
source code and no Dockerfile.

## Tests

Tests live in the `tests` Dagger module next to this one. Each test builds a throwaway
git repository inside a container, calls `plan` and checks only the returned plan.

```bash
dagger -m release/tests call all                          # every test
dagger -m release/tests call fix-bumps-patch              # one test
dagger -m release/tests functions                         # list tests
```

To add a test, add a `@func()` method to `tests/src/index.ts` that returns `"ok"` or
throws, and list it in `all`.
