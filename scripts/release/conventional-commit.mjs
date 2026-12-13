// conventional-commit.mjs - the release-plan core of the kit: the
// conventional-commit PR-title parse (the same regex and bump tables as
// ci/constants.py and ci/validate_pr_title.py: feat/perf/build/ci/revert/
// release/meta/module are minor, fix/chore/docs/style/refactor/test are
// patch, "!" is breaking/major), strict-semver versions and tags in the
// estate's release-tag grammar (vMAJOR.MINOR.PATCH with no leading zeros,
// no suffix, every component bounded at Number.MAX_SAFE_INTEGER), and the
// release plan that ties a title, the current version and a tag prefix to
// the next version and tag.
//
// Pure: strings in, structured results out. No I/O, no git, no clock, no
// network, no sleeps. Typed errors follow the house format
// "release-plan <component>: <problem>; input=<input>; remediation=<remediation>".
// Every component name is one of: title, version-parse, bump, tag-prefix.
// The echoed input of a title refusal is the collapsed single-line form of
// the title (a multi-line title must never shape a multi-line log line).

import { pathToFileURL } from "node:url"

// Typed error: names the component, the failing input, and the remediation.
export class ReleasePlanError extends Error {
  constructor(component, problem, input, remediation) {
    super(`release-plan ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "ReleasePlanError"
    this.component = component
    this.problem = problem
    this.input = input
    this.remediation = remediation
  }
}

// The conventional-commit tables, kept identical to ci/constants.py (the
// python PR-title CI check parses the same titles the same way; a divergence
// between the two would let CI accept a title the release plan refuses, so a
// test pins the type lists against the literals in CONTRIBUTING.md).
export const MINOR_TYPES = new Set(["feat", "perf", "build", "ci", "revert", "release", "meta", "module"])
export const PATCH_TYPES = new Set(["fix", "chore", "docs", "style", "refactor", "test"])
const CONVENTIONAL_COMMIT_PATTERN = /^(feat|fix|chore|docs|style|refactor|test|perf|build|ci|revert|release|meta|module)(\([a-zA-Z0-9_/-]+\))?(!)?:\s(.+)$/

// Strict semver: exactly three dot-separated numeric components, no leading
// zeros, no prefix, no suffix; every component fits Number.MAX_SAFE_INTEGER
// (the estate release-tag bound: Number() would round a longer digit run and
// compare versions wrong).
export const MAX_SAFE_COMPONENT = Number.MAX_SAFE_INTEGER
const VERSION_COMPONENT = /^\d+$/
export const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

const invalidTitle = (title) =>
  new ReleasePlanError("title", "the PR title is not a conventional-commit title", String(title ?? "").split("\n")[0].replace(/\s+/g, " ").slice(0, 200), "use type(scope)!: description; the accepted types and the bump ranking are in CONTRIBUTING.md")

// parseConventionalCommit - the structured parse of one PR title (the first
// line only, like the python validator). Returns
// { valid, type, scope, breaking, description, bump } and never throws: an
// invalid title answers valid: false with an error message (the same shape
// ci/validate_pr_title.py returns, so callers can treat the two alike).
export function parseConventionalCommit(title) {
  const invalid = {
    valid: false,
    type: null,
    scope: null,
    breaking: false,
    description: null,
    bump: null,
    error: `Message does not match conventional commit format: ${title}`,
  }
  if (typeof title !== "string" || title.trim() === "") return { ...invalid, error: "Empty commit message" }
  const firstLine = title.trim().split("\n")[0].trim()
  const match = CONVENTIONAL_COMMIT_PATTERN.exec(firstLine)
  if (match === null) return invalid
  const type = match[1]
  const scope = match[2] === undefined ? null : match[2].slice(1, -1)
  const breaking = match[3] === "!"
  const bump = breaking ? "major" : MINOR_TYPES.has(type) ? "minor" : PATCH_TYPES.has(type) ? "patch" : null
  return { valid: true, type, scope, breaking, description: match[4], bump }
}

// parseVersion - "X.Y.Z" -> [X, Y, Z]; anything else is a typed
// version-parse refusal (the estate release-tag grammar: no leading zeros,
// no prefix, no suffix, no component above Number.MAX_SAFE_INTEGER).
export function parseVersion(input) {
  const match = typeof input === "string" ? SEMVER_PATTERN.exec(input) : null
  if (match === null) {
    throw new ReleasePlanError("version-parse", "the version is not strict MAJOR.MINOR.PATCH (no leading zeros, no prefix, no suffix)", String(input), "pass the version exactly as the previous release tagged it, without the tag prefix")
  }
  const parts = [match[1], match[2], match[3]].map(Number)
  for (const part of parts) {
    if (part > MAX_SAFE_COMPONENT) {
      throw new ReleasePlanError("version-parse", "a version component is above Number.MAX_SAFE_INTEGER (a comparison would round it)", String(input), "the release history cannot reach this number; refuse rather than mis-compare")
    }
  }
  return parts
}

// bumpVersion - "1.2.3" + "major"|"minor"|"patch" -> the bumped string; the
// higher levels reset the lower ones. Anything but the three levels is a
// typed bump refusal (a plan with no bump is a caller bug, never a silent
// passthrough).
export function bumpVersion(version, bump) {
  const [major, minor, patch] = parseVersion(version)
  if (bump === "major") return `${major + 1}.0.0`
  if (bump === "minor") return `${major}.${minor + 1}.0`
  if (bump === "patch") return `${major}.${minor}.${patch + 1}`
  throw new ReleasePlanError("bump", "the bump level is not major, minor or patch", String(bump), "the bump comes from parseConventionalCommit (major/minor/patch); never plan a release from an unbumped title")
}

// checkTagPrefix - the tag prefix is required (the estate release-tag rule:
// no default) and must be plain text that cannot confuse a git ref: no
// whitespace, no leading dash, no glob or control characters.
export function checkTagPrefix(prefix) {
  if (typeof prefix !== "string" || prefix === "") {
    throw new ReleasePlanError("tag-prefix", "the tag prefix is empty (the estate release-tag rule names no default)", String(prefix), "pass the scope's declared prefix, e.g. v or ansible/v")
  }
  if (/[\s~^:?*[\\\x00-\x1f]/.test(prefix) || prefix.startsWith("-") || prefix.endsWith("/")) {
    throw new ReleasePlanError("tag-prefix", "the tag prefix carries characters a git ref may not or must not carry", String(prefix), "use letters, digits, dashes, slashes and dots only, e.g. v or ansible/v")
  }
  return prefix
}

// planFromTitle - the one call a release job makes: the PR title, the
// current version and the scope's tag prefix in, the full release plan out
// (the parsed title, the bump, the next version and the tag name). Refuses
// typed on an invalid title, a bad current version or a bad prefix.
export function planFromTitle({ title, currentVersion, tagPrefix }) {
  const parsed = parseConventionalCommit(title)
  if (!parsed.valid || parsed.bump === null) throw invalidTitle(title)
  checkTagPrefix(tagPrefix)
  const nextVersion = bumpVersion(currentVersion, parsed.bump)
  return {
    type: parsed.type,
    scope: parsed.scope,
    breaking: parsed.breaking,
    bump: parsed.bump,
    currentVersion,
    nextVersion,
    tag: `${tagPrefix}${nextVersion}`,
  }
}

// the CLI: the release job's interface. Inputs via argv (the workflow step
// passes them through its own env into the command line), the plan as one
// JSON line on stdout, typed refusals on stderr with exit 1.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const argv = process.argv.slice(2)
  const value = (flag) => {
    const at = argv.indexOf(flag)
    return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
  }
  try {
    const plan = planFromTitle({
      title: value("--title"),
      currentVersion: value("--current-version"),
      tagPrefix: value("--tag-prefix"),
    })
    console.log(JSON.stringify(plan))
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
