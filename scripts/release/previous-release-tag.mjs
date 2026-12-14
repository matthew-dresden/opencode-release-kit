// previous-release-tag.mjs - the resolution of the release tag a new release
// is measured against: the highest tag in the estate release-tag grammar
// strictly below the new release's tag, or null when the new release is the
// first. The tags listing is walked with the one shared page-walk
// (scripts/release/github-api.mjs: a listing that never ends is never
// truncated silently) and the comparison rides the shared strict-semver
// parser (scripts/release/conventional-commit.mjs), so "10 > 9" compares
// numerically where a lexical sort would misorder.
//
// The fetch implementation is an injectable seam; the default is global
// fetch (node >= 20). github.com only (the API base is not configurable; a
// GitHub Enterprise caller is a reviewed change).
//
// Typed errors follow the house format
// "previous-release-tag <component>: <problem>; input=<input>;
// remediation=<remediation>". Components: tag-parse, tag-prefix, api.
// A listing with no lower tag is NOT an error: the first release answers
// null (the callers pass "no previous tag" through as "notes for every
// merged pull request").

import { pathToFileURL } from "node:url"

import { parseVersion } from "./conventional-commit.mjs"
import { ghHeaders, walkPages } from "./github-api.mjs"
import { TAG_PREFIX_PATTERN } from "./tag-release.mjs"

// Typed error: names the component, the failing input, and the remediation.
export class PreviousReleaseTagError extends Error {
  constructor(component, problem, input, remediation) {
    super(`previous-release-tag ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "PreviousReleaseTagError"
    this.component = component
    this.problem = problem
    this.input = input
    this.remediation = remediation
  }
}

const checkShape = (tag) => {
  if (typeof tag !== "string" || TAG_PREFIX_PATTERN.test(tag) === false) {
    throw new PreviousReleaseTagError("tag-parse", "the tag is not <prefix>vMAJOR.MINOR.PATCH (strict semver, no leading zeros, no suffix)", String(tag), "pass the new release's tag exactly as the release plan computed it")
  }
  return tag
}

const checkPrefix = (prefix) => {
  if (typeof prefix !== "string" || prefix === "") {
    throw new PreviousReleaseTagError("tag-prefix", "the tag prefix is empty (the estate release-tag rule names no default)", String(prefix), "pass the scope's declared prefix, e.g. v or ansible/v")
  }
  return prefix
}

const releaseVersionOf = (name, tagPrefix) => {
  if (typeof name !== "string" || name.startsWith(tagPrefix) === false) return null
  const token = name.slice(tagPrefix.length)
  try {
    return parseVersion(token)
  } catch {
    return null // not a release tag (a suffix, a leading zero): not a candidate
  }
}

const isBelow = (candidate, reference) => {
  for (let i = 0; i < 3; i += 1) {
    if (candidate[i] !== reference[i]) return candidate[i] < reference[i]
  }
  return false
}

// previousReleaseTagFromNames - the pure pick over tag names: the
// grammar-valid tag with the highest version strictly below afterTag, or
// null. Tags outside the declared prefix or outside the strict grammar are
// ignored (they are not release coordinates of this scope).
export function previousReleaseTagFromNames({ afterTag, names, tagPrefix }) {
  checkShape(afterTag)
  checkPrefix(tagPrefix)
  const after = parseVersion(afterTag.startsWith(tagPrefix) ? afterTag.slice(tagPrefix.length) : afterTag)
  return highestBelow({ names, tagPrefix, ceiling: after })
}

// latestReleaseTagFromNames - the pure pick over tag names for the release-PR
// arm: the grammar-valid tag with the highest version (no ceiling - "latest"
// is measured from nothing), or null when the repository has no release tag
// yet. Same ignore rules as the strictly-below pick.
export function latestReleaseTagFromNames({ names, tagPrefix }) {
  checkPrefix(tagPrefix)
  return highestBelow({ names, tagPrefix, ceiling: null })
}

function highestBelow({ names, tagPrefix, ceiling }) {
  let best = null
  let bestVersion = null
  for (const name of names ?? []) {
    const version = releaseVersionOf(name, tagPrefix)
    if (version === null) continue
    if (ceiling !== null && isBelow(version, ceiling) === false) continue
    if (bestVersion === null || isBelow(bestVersion, version)) {
      best = name
      bestVersion = version
    }
  }
  return best
}

// resolvePreviousReleaseTag - the loader: walks the repository's tags listing
// through the injected fetch and answers the pure pick. Null when none (the
// first release).
export async function resolvePreviousReleaseTag({ repo, afterTag, tagPrefix, token, fetchImpl = globalThis.fetch }) {
  checkShape(afterTag)
  checkPrefix(tagPrefix)
  if (typeof fetchImpl !== "function") {
    throw new PreviousReleaseTagError("api", "no fetch implementation is available", repo, "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  const get = async (path, what) => {
    let response
    try {
      response = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, { headers: ghHeaders(token) })
    } catch (error) {
      throw new PreviousReleaseTagError("api", `the ${what} request failed (${error.message})`, path, "check the network and the token, then re-run")
    }
    let body
    try {
      body = await response.json()
    } catch (error) {
      throw new PreviousReleaseTagError("api", `the ${what} request answered ${response.status} with an unparseable body (${error.message})`, path, "check the repository and the token scopes, then re-run")
    }
    if (!response.ok) {
      throw new PreviousReleaseTagError("api", `the ${what} request answered ${response.status} (${body.message ?? "no message"})`, path, "check the repository and the token scopes, then re-run")
    }
    return body
  }
  const entries = await walkPages({
    get: (path) => get(`/tags${path}`, "tags"),
    firstPath: "",
    what: "tags",
    makeError: (component, problem, input, remediation) => new PreviousReleaseTagError(component, problem, input, remediation),
  })
  return previousReleaseTagFromNames({ afterTag, names: entries.map((entry) => entry?.name), tagPrefix })
}

// the CLI: the release workflow's resolve step. One line on stdout (the tag
// name, or an empty line for the first release), typed refusals on stderr
// with exit 1; --output names a GITHUB_OUTPUT-style file (previous-tag=...).
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
export async function runCli(argv, { fetchImpl = globalThis.fetch, writeOutputFile } = {}) {
  const value = (flag) => {
    const at = argv.indexOf(flag)
    return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
  }
  const repo = value("--repo")
  const afterTag = value("--after-tag")
  const tagPrefix = value("--tag-prefix")
  const output = value("--output")
  try {
    if (repo === undefined || afterTag === undefined || tagPrefix === undefined) {
      throw new PreviousReleaseTagError("tag-parse", "a required argument is missing (--repo, --after-tag, --tag-prefix)", "(arguments)", "pass --repo OWNER/REPO --after-tag <new tag> --tag-prefix <prefix>")
    }
    const tag = await resolvePreviousReleaseTag({ repo, afterTag, tagPrefix, token: process.env.RELEASE_KIT_TOKEN, fetchImpl })
    process.stdout.write(`${tag ?? ""}\n`)
    if (output !== undefined) {
      const writer = writeOutputFile ?? (await defaultOutputWriter())
      writer(output, tag)
    }
    return { code: 0, stdout: `${tag ?? ""}\n`, stderr: "" }
  } catch (error) {
    const line = error instanceof PreviousReleaseTagError ? error.message : `previous-release-tag input: ${error.message}; input=(see the README usage section); remediation=pass --repo, --after-tag and --tag-prefix`
    process.stderr.write(`${line}\n`)
    return { code: 1, stdout: "", stderr: `${line}\n` }
  }
}

async function defaultOutputWriter() {
  const { appendFileSync } = await import("node:fs")
  return (output, tag) => appendFileSync(output, `previous-tag=${tag ?? ""}\n`)
}

if (isMain) {
  const code = (await runCli(process.argv.slice(2))).code
  if (code !== 0) process.exit(code)
}
