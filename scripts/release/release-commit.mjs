// release-commit.mjs - the release-commit parse of the kit's release
// workflow: the squash-merge subject the release PR leaves on main
// ("chore(release): vX.Y.Z", optionally carrying the squash "(#N)" suffix)
// parsed into { isRelease, version, tag }. The two release jobs of
// .github/workflows/release.yml both read this parse: the release-PR arm
// skips when the push IS a release commit, the tag arm acts ONLY when it is.
//
// Pure: strings in, structured results out. No I/O, no git, no clock, no
// network. The version is validated with the shared strict-semver parser
// (scripts/release/conventional-commit.mjs: no leading zeros, no suffix) and
// the tag prefix with the shared tag-prefix check, so the parse cannot bless
// a tag the immutable-tag executor would refuse. A "!" on the release type
// is refused typed: a release commit bumps nothing, so it is never a
// breaking change.
//
// Typed errors follow the house format
// "release-commit <component>: <problem>; input=<input>; remediation=<remediation>".
// Components: title, version-parse, tag-prefix. A title that is not a
// release commit is NOT an error: the common case answers isRelease false.

import { pathToFileURL } from "node:url"

import { parseVersion, checkTagPrefix } from "./conventional-commit.mjs"

// The release-commit subject: the type is exactly "chore" with the
// "release" scope and no "!", then the (possibly prefixed) strict version.
// The squash suffix "(#N)" and any trailing text after it are not part of
// the match - the version is pinned by the capture, the rest is decoration.
const RELEASE_COMMIT_PATTERN = /^chore\(release\):\s*([^!\s][^\s]*)(?:\s|$)/
const BREAKING_RELEASE_PATTERN = /^chore\(release\)!:/

// Typed error: names the component, the failing input, and the remediation.
export class ReleaseCommitError extends Error {
  constructor(component, problem, input, remediation) {
    super(`release-commit ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "ReleaseCommitError"
    this.component = component
    this.problem = problem
    this.input = input
    this.remediation = remediation
  }
}

// parseReleaseCommit - the structured parse of one commit subject (the first
// line only, like the sibling parsers). Returns
// { isRelease: false, version: null, tag: null } for anything that is not a
// release commit and never throws for one; a release commit whose version or
// prefix fails the shared strictness checks throws the typed refusal.
export function parseReleaseCommit({ title, tagPrefix }) {
  try {
    checkTagPrefix(tagPrefix)
  } catch (error) {
    throw new ReleaseCommitError("tag-prefix", error.problem, error.input, error.remediation)
  }
  const firstLine = typeof title === "string" ? title.trim().split("\n")[0].trim() : ""
  if (BREAKING_RELEASE_PATTERN.test(firstLine)) {
    throw new ReleaseCommitError(
      "title",
      "the release commit carries a breaking ! marker (a release commit bumps nothing)",
      firstLine,
      "open release PRs without the !; a breaking change lives on the content pull request that justifies the major bump",
    )
  }
  const match = RELEASE_COMMIT_PATTERN.exec(firstLine)
  if (match === null) return { isRelease: false, version: null, tag: null }
  let version
  try {
    const token = match[1].startsWith(tagPrefix) ? match[1].slice(tagPrefix.length) : match[1]
    version = parseVersion(token).join(".")
  } catch (error) {
    throw new ReleaseCommitError("version-parse", error.problem, firstLine, "the release PR writes the version; a non-strict version there is a pipeline bug - re-open the release PR, never hand-edit the version")
  }
  return { isRelease: true, version, tag: `${tagPrefix}${version}` }
}

// the CLI: the release workflow's plan step. Inputs via argv (the workflow
// step passes the commit title and the tag prefix through its own env into
// the command line), the parse as one JSON line on stdout, typed refusals on
// stderr with exit 1. --output names a GITHUB_OUTPUT-style file the step
// hands the workflow: is-release, version and tag as key=value lines.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
export async function runCli(argv, { writeOutputFile } = {}) {
  const value = (flag) => {
    const at = argv.indexOf(flag)
    return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
  }
  const title = value("--title")
  const tagPrefix = value("--tag-prefix")
  const output = value("--output")
  try {
    if (title === undefined || tagPrefix === undefined) {
      throw new ReleaseCommitError("input", "the --title or --tag-prefix argument is missing", "(arguments)", "pass --title \"$COMMIT_TITLE\" and --tag-prefix from the workflow's env")
    }
    const parsed = parseReleaseCommit({ title, tagPrefix })
    process.stdout.write(`${JSON.stringify(parsed)}\n`)
    if (output !== undefined) {
      const writer = writeOutputFile ?? (await defaultOutputWriter())
      writer(output, parsed)
    }
    return { code: 0, stdout: `${JSON.stringify(parsed)}\n`, stderr: "" }
  } catch (error) {
    const line = error instanceof ReleaseCommitError ? error.message : `release-commit input: ${error.message}; input=(see the README usage section); remediation=pass --title and --tag-prefix`
    process.stderr.write(`${line}\n`)
    return { code: 1, stdout: "", stderr: `${line}\n` }
  }
}

// The GITHUB_OUTPUT writer is the CLI's one I/O edge; node:fs binds lazily
// so importing the module stays free of I/O (the modules' convention).
async function defaultOutputWriter() {
  const { appendFileSync } = await import("node:fs")
  return (output, parsed) => appendFileSync(output, `is-release=${parsed.isRelease}\nversion=${parsed.version ?? ""}\ntag=${parsed.tag ?? ""}\n`)
}

if (isMain) {
  const code = (await runCli(process.argv.slice(2))).code
  if (code !== 0) process.exit(code)
}
