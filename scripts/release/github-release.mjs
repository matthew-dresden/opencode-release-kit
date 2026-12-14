// github-release.mjs - the GitHub-release creator of the kit's release
// workflow: a release is created once per release tag, attached to the tag
// the immutable-tag executor has already created (the release body carries
// the house notes release-notes.mjs generated). An existing release for the
// tag is the idempotent noop of a partial-publish re-run (nothing is
// written); the tag is never re-targeted and the release is never rewritten.
//
// The fetch implementation is an injectable seam; the default is global
// fetch (node >= 20). github.com only (the API base is not configurable; a
// GitHub Enterprise caller is a reviewed change).
//
// Typed errors follow the house format
// "github-release <component>: <problem>; input=<input>; remediation=<remediation>".
// Components: tag-parse, body, api.

import { pathToFileURL } from "node:url"

import { ghHeaders } from "./github-api.mjs"
import { TAG_PREFIX_PATTERN } from "./tag-release.mjs"

// Typed error: names the component, the failing input, and the remediation.
export class GithubReleaseError extends Error {
  constructor(component, problem, input, remediation) {
    super(`github-release ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "GithubReleaseError"
    this.component = component
    this.problem = problem
    this.input = input
    this.remediation = remediation
  }
}

const checkTag = (tag) => {
  if (typeof tag !== "string" || TAG_PREFIX_PATTERN.test(tag) === false) {
    throw new GithubReleaseError("tag-parse", "the tag is not <prefix>vMAJOR.MINOR.PATCH (strict semver, no leading zeros, no suffix)", String(tag), "plan the tag with scripts/release/conventional-commit.mjs planFromTitle, never by hand")
  }
  return tag
}

const checkBody = (body) => {
  if (typeof body !== "string" || body.trim() === "") {
    throw new GithubReleaseError("body", "the release notes body is empty", String(body ?? null), "generate the notes with scripts/release/release-notes.mjs and pass them through --notes-file; a release without notes is a caller bug")
  }
  return body
}

// createGithubRelease - the executor: reads the release for the tag (404 =
// does not exist), and on create POSTs it with the tag as its name. The
// target_commitish is never sent: the tag already points at the release
// commit, and a release must never re-target it.
export async function createGithubRelease({ repo, tag, body, token, fetchImpl = globalThis.fetch }) {
  checkTag(tag)
  checkBody(body)
  if (typeof fetchImpl !== "function") {
    throw new GithubReleaseError("api", "no fetch implementation is available", repo, "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  const call = async (path, what, options) => {
    let response
    try {
      response = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, { headers: ghHeaders(token), ...options })
    } catch (error) {
      throw new GithubReleaseError("api", `the ${what} request failed (${error.message})`, path, "check the network and the token, then re-run")
    }
    let payload
    try {
      payload = await response.json()
    } catch (error) {
      throw new GithubReleaseError("api", `the ${what} request answered ${response.status} with an unparseable body (${error.message})`, path, "check the repository and the token scopes, then re-run")
    }
    if (!response.ok) {
      throw new GithubReleaseError("api", `the ${what} request answered ${response.status} (${payload.message ?? "no message"})`, path, "check the repository, the tag and the token scopes, then re-run")
    }
    return payload
  }
  let existing
  try {
    existing = await call(`/releases/tags/${tag}`, "release read", { method: "GET" })
  } catch (error) {
    if (!/answered 404/.test(error.message)) throw error
    existing = null
  }
  if (existing !== null && existing !== undefined) {
    return { action: "exists", url: existing.html_url ?? null }
  }
  const release = await call("/releases", "release create", { method: "POST", body: JSON.stringify({ tag_name: tag, name: tag, body }) })
  return { action: "created", url: release?.html_url ?? null }
}

// the CLI: the release workflow's publish step. The notes come from
// --notes-file (what release-notes.mjs --out wrote), the release URL lands
// on stdout as one line and, with --output, in a GITHUB_OUTPUT-style file
// (release-url=...). Typed refusals on stderr with exit 1.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
export async function runCli(argv, { fetchImpl = globalThis.fetch, readNotesFile, writeOutputFile } = {}) {
  const value = (flag) => {
    const at = argv.indexOf(flag)
    return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
  }
  const repo = value("--repo")
  const tag = value("--tag")
  const notesFile = value("--notes-file")
  const output = value("--output")
  try {
    if (repo === undefined || tag === undefined || notesFile === undefined) {
      throw new GithubReleaseError("api", "a required argument is missing (--repo, --tag, --notes-file)", "(arguments)", "pass --repo OWNER/REPO --tag <release tag> --notes-file <file release-notes.mjs --out wrote>")
    }
    const reader = readNotesFile ?? (await defaultNotesReader())
    const body = reader(notesFile)
    const result = await createGithubRelease({ repo, tag, body, token: process.env.RELEASE_KIT_TOKEN, fetchImpl })
    process.stdout.write(`${result.url ?? ""}\n`)
    if (output !== undefined) {
      const writer = writeOutputFile ?? (await defaultOutputWriter())
      writer(output, result.url ?? "")
    }
    return { code: 0, stdout: `${result.url ?? ""}\n`, stderr: "", result }
  } catch (error) {
    const line = error instanceof GithubReleaseError ? error.message : `github-release input: ${error.message}; input=(see the README usage section); remediation=pass --repo, --tag and --notes-file`
    process.stderr.write(`${line}\n`)
    return { code: 1, stdout: "", stderr: `${line}\n` }
  }
}

async function defaultNotesReader() {
  const { readFileSync } = await import("node:fs")
  return (path) => readFileSync(path, "utf-8")
}

async function defaultOutputWriter() {
  const { appendFileSync } = await import("node:fs")
  return (output, url) => appendFileSync(output, `release-url=${url}\n`)
}

if (isMain) {
  const code = (await runCli(process.argv.slice(2))).code
  if (code !== 0) process.exit(code)
}
