/**
 * git-cliff configuration for TypeHass-style Releases.
 *
 * - Only `vX.Y.Z` tags count as Releases.
 * - `feat` bumps the minor version, `fix` the patch version, and a breaking
 *   change bumps the minor version while on 0.x (major from 1.0 on).
 * - `docs`, `ci`, `chore`, `test` and `refactor` commits are left out of the
 *   changelog (and so never cause a Release), unless they are breaking.
 * - Breaking changes get their own section at the top of each Release and
 *   are marked **BREAKING** on their line.
 */

const tagPattern = `tag_pattern = "^v[0-9]+\\\\.[0-9]+\\\\.[0-9]+$"`;

const bump = `
[bump]
features_always_bump_minor = true
breaking_always_bump_major = false
initial_tag = "v0.1.0"
`;

const changelog = `
[changelog]
header = """
# Changelog
"""
body = '''
## [{{ version | trim_start_matches(pat="v") }}] - {{ timestamp | date(format="%Y-%m-%d") }}
{% for group, commits in commits | group_by(attribute="group") %}
### {{ group | striptags | trim }}
{% for commit in commits %}
- {% if commit.breaking %}**BREAKING:** {% endif %}{% if commit.scope %}**{{ commit.scope }}:** {% endif %}{{ commit.message | upper_first }}
{%- if commit.breaking and commit.breaking_description and commit.breaking_description != commit.message %} ({{ commit.breaking_description }}){% endif %}
{%- endfor %}
{% endfor %}
'''
trim = false
footer = ""
`;

/** The configuration used to compute the version and render changelogs. */
export const releaseConfig = `${changelog}
[git]
conventional_commits = true
filter_unconventional = true
protect_breaking_commits = true
filter_commits = false
sort_commits = "newest"
${tagPattern}
commit_parsers = [
  { field = "breaking", pattern = "true", group = "<!-- 0 -->Breaking changes" },
  { message = "^feat", group = "<!-- 1 -->Features" },
  { message = "^fix", group = "<!-- 2 -->Bug fixes" },
  { message = "^(docs|ci|chore|test|refactor)", skip = true },
  { message = "^perf", group = "<!-- 3 -->Performance" },
  { message = ".*", group = "<!-- 4 -->Other changes" },
]
${bump}`;

/**
 * A configuration that keeps every conventional commit, used only to read
 * footers (`Release-As:`) of commits the changelog leaves out.
 */
export const scanConfig = `${changelog}
[git]
conventional_commits = true
filter_unconventional = true
filter_commits = false
sort_commits = "newest"
${tagPattern}
commit_parsers = []
${bump}`;
