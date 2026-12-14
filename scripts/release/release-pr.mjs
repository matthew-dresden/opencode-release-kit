// release-pr.mjs - the release-PR orchestrator of the kit's release
// workflow: on every push of conventional commits to the release branch,
// compute the next semver from the commits since the last release tag
// (through scripts/release/conventional-commit.mjs's shared tables), build
// the release content (the bumped package.json and the house changelog block
// from scripts/release/release-notes.mjs), publish the release branch
// (scripts/release/release-branch.mjs) and open or refresh the release pull
// request. A push that IS a release commit and a range with no commits are
// structured skips (the workflow's release-commit plan already gated the
// first; both are checked, so a caller bug can never double-release).
//
// Every GitHub call rides the injected fetch (the default is global fetch,
// node >= 20). github.com only (the API base is not configurable; a GitHub
// Enterprise caller is a reviewed change). The date is an explicit input:
// no module here reads a clock (the workflow's step supplies it).
//
// Typed errors follow the house format
// "release-pr <component>: <problem>; input=<input>; remediation=<remediation>".
// Components: title, version-parse, version-file, release-commit, api,
// tag-prefix, branch-prefix.

import { pathToFileURL } from "node:url"

import { bumpVersion, checkTagPrefix, parseConventionalCommit, parseVersion } from "./conventional-commit.mjs"
import { ghHeaders, walkPages, MAX_PAGES, PER_PAGE } from "./github-api.mjs"
import { buildReleaseNotes, fetchMergedPullRequests, prependChangelog } from "./release-notes.mjs"
import { publishReleaseBranch } from "./release-branch.mjs"
import { parseReleaseCommit, ReleaseCommitError } from "./release-commit.mjs"
import { latestReleaseTagFromNames } from "./previous-release-tag.mjs"

const SHA_PATTERN = /^[0-9a-f]{40}$/
const BUMP_RANK = { patch: 1, minor: 2, major: 3 }

// Typed error: names the component, the failing input, and the remediation.
export class ReleasePrError extends Error {
  constructor(component, problem, input, remediation) {
    super(`release-pr ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "ReleasePrError"
    this.component = component
    this.problem = problem
    this.input = input
    this.remediation = remediation
  }
}

// planRelease - the pure release plan over one squash-merge range: the head
// commit's subject plus every commit subject since the last release tag.
// The bump is the HIGHEST across the range (a fix merged after a feat must
// not pull the release down). Answers the structured skip for an empty
// range; refuses typed on a non-conventional subject anywhere in the range
// (the pr-title CI owns subjects) and on an untagged release commit inside
// the range (a release commit without its tag is a broken release).
export function planRelease({ title, currentVersion, tagPrefix, commitSubjects }) {
  try {
    checkTagPrefix(tagPrefix)
  } catch (error) {
    throw new ReleasePrError("tag-prefix", error.problem, error.input, error.remediation)
  }
  const head = parseConventionalCommit(title)
  if (!head.valid || head.bump === null) {
    throw new ReleasePrError(
      "title",
      "the head commit's subject is not a conventional-commit title",
      String(title ?? "").split("\n")[0].replace(/\s+/g, " ").slice(0, 200),
      "the pr-title check enforces conventional-commit subjects on every pull request; a hand push must follow the same grammar",
    )
  }
  if (!Array.isArray(commitSubjects) || commitSubjects.length === 0) {
    return { action: "skip", reason: "no-commits" }
  }
  let bump = null
  let subject = null
  let breaking = null
  let scope = null
  for (const candidate of commitSubjects) {
    const releaseCommit = parseReleaseCommitSafe(candidate)
    if (releaseCommit !== null) {
      throw new ReleasePrError(
        "release-commit",
        `the range holds an untagged release commit (${releaseCommit})`,
        String(candidate).slice(0, 200),
        "a release commit must carry its tag: the tag executor acts on the release commit's own push; fix the missing tag before releasing again",
      )
    }
    const parsed = parseConventionalCommit(candidate)
    if (!parsed.valid || parsed.bump === null) {
      throw new ReleasePrError(
        "title",
        "a commit since the last release tag is not a conventional-commit title",
        String(candidate ?? "").split("\n")[0].replace(/\s+/g, " ").slice(0, 200),
        "the pr-title check enforces conventional-commit subjects on every pull request; a hand push must follow the same grammar",
      )
    }
    if (bump === null || BUMP_RANK[parsed.bump] > BUMP_RANK[bump]) {
      bump = parsed.bump
      subject = parsed.description
      breaking = parsed.breaking
      scope = parsed.scope
    }
  }
  let current
  try {
    current = parseVersion(currentVersion)
  } catch (error) {
    throw new ReleasePrError("version-parse", error.problem, error.input, error.remediation)
  }
  const nextVersion = bumpVersion(current.join("."), bump)
  return { type: head.type, scope, breaking, bump, subject, currentVersion: current.join("."), nextVersion, tag: `${tagPrefix}${nextVersion}` }
}

// parseReleaseCommitSafe - a subject that IS a release commit answers its
// tag; anything else answers null (the range's ordinary commits). A
// non-release subject that merely fails the release-commit grammar is not a
// refusal here: the conventional-commit parse below owns those.
function parseReleaseCommitSafe(subject) {
  try {
    const parsed = parseReleaseCommit({ title: subject, tagPrefix: "v" })
    return parsed.isRelease ? parsed.tag : null
  } catch (error) {
    if (error instanceof ReleaseCommitError && error.component === "title") return null
    throw error
  }
}

// buildReleasePrContents - the release PR's file contents: the package.json
// with the bumped version (2-space JSON, trailing newline) and the
// CHANGELOG.md with the house block prepended. The date is explicit (the
// caller's I/O edge); the entries are the merged pull requests since the
// last release tag.
export function buildReleasePrContents({ currentPackageJson, currentChangelog, version, date, entries }) {
  let parsed
  try {
    parsed = JSON.parse(currentPackageJson)
  } catch (error) {
    throw new ReleasePrError("version-file", `package.json is not valid JSON (${error.message})`, "(the file's content)", "the release pipeline owns package.json; repair it in a reviewed change, never in the release PR")
  }
  if (typeof parsed?.version !== "string") {
    throw new ReleasePrError("version-file", "package.json carries no version string", "(the file's content)", "the estate repos release through package.json's version; a repository without one is not a release-kit caller")
  }
  try {
    parseVersion(parsed.version)
  } catch (error) {
    throw new ReleasePrError("version-file", error.problem, parsed.version, error.remediation)
  }
  const packageJson = `${JSON.stringify({ ...parsed, version }, null, 2)}\n`
  const block = buildReleaseNotes({ version, date, entries })
  const changelog = prependChangelog(typeof currentChangelog === "string" ? currentChangelog : "", block)
  return { "package.json": packageJson, "CHANGELOG.md": changelog }
}

// releasePrBody - the pull request body: the plan, the executor chain and
// the merged pull requests the notes were built from.
export function releasePrBody({ plan, sinceTag, entries }) {
  const lines = [
    `Automated release PR: ${plan.tag} (${plan.bump} bump from ${plan.currentVersion}).`,
    "",
    `- the next version is the highest bump across the conventional commits since ${sinceTag ?? "the repository's first release"} (scripts/release/conventional-commit.mjs)`,
    "- merging this pull request tags the merge commit (scripts/release/tag-release.mjs --execute; tags are immutable) and publishes the GitHub release with generated notes (scripts/release/release-notes.mjs)",
    "",
    sinceTag === null ? "Merged since the first release:" : `Merged since ${sinceTag}:`,
    ...entries.map((entry) => `- ${entry.title} (#${entry.number})`),
  ]
  return lines.join("\n")
}

// runReleasePr - the orchestrator walk. Returns one structured result:
//   { action: "skip-release-commit" }
//   { action: "skip-no-commits" }
//   { action: "pr-exists", branch, tag, nextVersion, prNumber, prUrl }
//   { action: "pr-created", branch, tag, nextVersion, prNumber, prUrl }
export async function runReleasePr({ repo, title, tagPrefix, branchPrefix, baseBranch, date, token, fetchImpl = globalThis.fetch }) {
  // The gate runs twice by design: the workflow's plan step gates the job,
  // and the orchestrator refuses to double-release even if a caller wires it
  // wrong.
  const releaseCommit = parseReleaseCommit({ title, tagPrefix })
  if (releaseCommit.isRelease) return { action: "skip-release-commit" }
  try {
    checkTagPrefix(tagPrefix)
  } catch (error) {
    throw new ReleasePrError("tag-prefix", error.problem, error.input, error.remediation)
  }
  if (typeof branchPrefix !== "string" || branchPrefix === "" || branchPrefix.endsWith("/") === false) {
    throw new ReleasePrError("branch-prefix", "the release branch prefix must be non-empty and end in /", String(branchPrefix ?? null), "pass the scope's declared prefix, e.g. release/")
  }
  if (typeof fetchImpl !== "function") {
    throw new ReleasePrError("api", "no fetch implementation is available", repo, "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  const apiRoot = "https://api.github.com"
  const get = async (path, what) => {
    let response
    try {
      response = await fetchImpl(`${apiRoot}/repos/${repo}${path}`, { headers: ghHeaders(token) })
    } catch (error) {
      throw new ReleasePrError("api", `the ${what} request failed (${error.message})`, path, "check the network and the token, then re-run")
    }
    let body
    try {
      body = await response.json()
    } catch (error) {
      throw new ReleasePrError("api", `the ${what} request answered ${response.status} with an unparseable body (${error.message})`, path, "check the repository and the token scopes, then re-run")
    }
    if (!response.ok) {
      throw new ReleasePrError("api", `the ${what} request answered ${response.status} (${body.message ?? "no message"})`, path, "check the repository and the token scopes, then re-run")
    }
    return body
  }
  // 1. the base branch's head commit (the release is measured against it)
  const baseRef = await get(`/git/ref/heads/${baseBranch}`, "base-branch read")
  const baseSha = baseRef?.object?.sha
  if (typeof baseSha !== "string" || SHA_PATTERN.test(baseSha) === false) {
    throw new ReleasePrError("api", "the base branch ref does not name a commit sha", baseBranch, "check the base branch name and the repository, then re-run")
  }
  // 2. the latest release tag: the walk keeps every tag's commit sha; the
  // range stops at it and the notes measure from it. The first release has
  // none (null): the range runs from the beginning and the notes list every
  // merged pull request.
  const tagEntries = await walkPages({
    get: (path) => get(`/tags${path}`, "tags"),
    firstPath: "",
    what: "tags",
    makeError: (component, problem, input, remediation) => new ReleasePrError(component, problem, input, remediation),
  })
  const latestTagName = latestReleaseTagFromNames({ names: tagEntries.map((entry) => entry?.name), tagPrefix })
  const sinceTag = latestTagName === null ? null : { name: latestTagName, sha: tagEntries.find((entry) => entry?.name === latestTagName)?.commit?.sha ?? null }
  // 3. the commit subjects since the tag (exclusive), reverse-chronological
  // pages walked until the tagged commit appears; the walk cap (the shared
  // MAX_PAGES) still bounds the no-tag walk.
  const commitSubjects = []
  for (let page = 1; ; page += 1) {
    const commits = await get(`/commits?sha=${baseBranch}&per_page=${PER_PAGE}&page=${page}`, "commits")
    if (!Array.isArray(commits) || commits.length === 0) break
    let stopped = false
    for (const entry of commits) {
      if (sinceTag !== null && entry?.sha === sinceTag.sha) {
        stopped = true
        break
      }
      commitSubjects.push(String(entry?.commit?.message ?? "").split("\n")[0])
    }
    if (stopped) break
    if (commits.length < PER_PAGE) break
    if (page === MAX_PAGES) {
      throw new ReleasePrError("api", `the commit listing did not reach the last release tag within ${MAX_PAGES} pages`, baseBranch, "the listing outran the walk cap; narrow the history or raise the cap in a reviewed change, never truncate")
    }
  }
  // 4. the plan (the shared tables; a structured skip when the range is empty)
  const contentsRead = async (path) => {
    let response
    try {
      response = await fetchImpl(`${apiRoot}/repos/${repo}/contents/${path}?ref=${baseSha}`, { headers: ghHeaders(token) })
    } catch (error) {
      throw new ReleasePrError("api", `the content read of ${path} failed (${error.message})`, path, "check the network and the token, then re-run")
    }
    if (response.status === 404) return null
    let body
    try {
      body = await response.json()
    } catch (error) {
      throw new ReleasePrError("api", `the content read of ${path} answered ${response.status} with an unparseable body (${error.message})`, path, "check the repository and the token scopes, then re-run")
    }
    if (!response.ok) {
      throw new ReleasePrError("api", `the content read of ${path} answered ${response.status} (${body.message ?? "no message"})`, path, "check the repository and the token scopes, then re-run")
    }
    if (body?.encoding !== "base64" || typeof body?.content !== "string") {
      throw new ReleasePrError("api", `the content read of ${path} carries no base64 content`, path, "the contents API answers base64 for small files; a larger file needs the blob API in a reviewed change")
    }
    return Buffer.from(body.content, "base64").toString("utf8")
  }
  const packageJson = await contentsRead("package.json")
  if (packageJson === null) {
    throw new ReleasePrError("version-file", "package.json does not exist on the base branch", "package.json", "the estate repos release through package.json's version; a repository without one is not a release-kit caller")
  }
  let currentVersion
  try {
    currentVersion = parseVersion(String(JSON.parse(packageJson)?.version)).join(".")
  } catch (error) {
    throw new ReleasePrError("version-file", error instanceof ReleasePrError ? error.problem : `package.json is not valid JSON (${error.message})`, "(the file's content)", error instanceof ReleasePrError ? error.remediation : "the release pipeline owns package.json; repair it in a reviewed change, never in the release PR")
  }
  const plan = planRelease({ title, currentVersion, tagPrefix, commitSubjects })
  if (plan.action === "skip") return { action: "skip-no-commits" }
  // 5. the release content (the bumped file and the house changelog block)
  const changelog = await contentsRead("CHANGELOG.md")
  const entries = await fetchMergedPullRequests({ repo, sinceTag: sinceTag?.name ?? null, token, fetchImpl })
  const files = buildReleasePrContents({ currentPackageJson: packageJson, currentChangelog: changelog, version: plan.nextVersion, date, entries })
  // 6. publish the release branch (created once, fast-forwarded, never moved)
  const branch = `${branchPrefix}${plan.tag}`
  const published = await publishReleaseBranch({ repo, branch, baseSha, message: `chore(release): ${plan.tag}`, files: Object.entries(files).map(([path, content]) => ({ path, content })), token, fetchImpl })
  // 7. open the PR when none is open for this branch
  const owner = repo.split("/")[0]
  const open = await get(`/pulls?state=open&base=${baseBranch}&head=${owner}:${branch}`, "open-pull-requests read")
  const existing = Array.isArray(open) ? open[0] : null
  if (existing !== null && existing !== undefined) {
    return { action: "pr-exists", branch, tag: plan.tag, nextVersion: plan.nextVersion, publish: published.action, prNumber: existing.number, prUrl: existing.html_url ?? null }
  }
  const created = await fetchImpl(`${apiRoot}/repos/${repo}/pulls`, {
    method: "POST",
    headers: ghHeaders(token),
    body: JSON.stringify({ title: `chore(release): ${plan.tag}`, head: branch, base: baseBranch, body: releasePrBody({ plan, sinceTag: sinceTag?.name ?? null, entries }) }),
  })
  let createdBody
  try {
    createdBody = await created.json()
  } catch (error) {
    throw new ReleasePrError("api", `the pull-request create answered ${created.status} with an unparseable body (${error.message})`, "/pulls", "check the repository and the token scopes, then re-run")
  }
  if (!created.ok) {
    throw new ReleasePrError("api", `the pull-request create answered ${created.status} (${createdBody.message ?? "no message"})`, "/pulls", "a 422 with the PR already open is the pr-exists path's race: re-run the job, the existing PR is the release")
  }
  return { action: "pr-created", branch, tag: plan.tag, nextVersion: plan.nextVersion, publish: published.action, prNumber: createdBody.number, prUrl: createdBody.html_url ?? null }
}

// the CLI: the release workflow's release-PR step. Inputs via argv (the
// workflow step passes them through its own env into the command line), one
// result line on stdout, typed refusals on stderr with exit 1; --output
// names a GITHUB_OUTPUT-style file (pr-number, branch, tag). The token is
// the RELEASE_KIT_TOKEN environment (never an argv).
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
export async function runCli(argv, { fetchImpl = globalThis.fetch, writeOutputFile } = {}) {
  const value = (flag) => {
    const at = argv.indexOf(flag)
    return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
  }
  const repo = value("--repo")
  const title = value("--title")
  const tagPrefix = value("--tag-prefix")
  const branchPrefix = value("--branch-prefix")
  const baseBranch = value("--base-branch")
  const date = value("--date")
  const output = value("--output")
  try {
    if (repo === undefined || title === undefined || tagPrefix === undefined || date === undefined) {
      throw new ReleasePrError("api", "a required argument is missing (--repo, --title, --tag-prefix, --date)", "(arguments)", "pass --repo OWNER/REPO --title \"$COMMIT_TITLE\" --tag-prefix <prefix> --branch-prefix <prefix> --base-branch <branch> --date YYYY-MM-DD")
    }
    const result = await runReleasePr({
      repo,
      title,
      tagPrefix,
      branchPrefix: branchPrefix ?? "release/",
      baseBranch: baseBranch ?? "main",
      date,
      token: process.env.RELEASE_KIT_TOKEN,
      fetchImpl,
    })
    const line = result.action.startsWith("skip") ? `release-pr: skip (${result.action})` : `release-pr: ${result.action} ${result.tag} on ${result.branch} (PR #${result.prNumber})`
    process.stdout.write(`${line}\n`)
    if (output !== undefined) {
      const writer = writeOutputFile ?? (await defaultOutputWriter())
      writer(output, result)
    }
    return { code: 0, stdout: `${line}\n`, stderr: "", result }
  } catch (error) {
    const line = error instanceof ReleasePrError || error instanceof ReleaseCommitError ? error.message : `release-pr input: ${error.message}; input=(see the README usage section); remediation=pass --repo, --title, --tag-prefix and --date`
    process.stderr.write(`${line}\n`)
    return { code: 1, stdout: "", stderr: `${line}\n` }
  }
}

async function defaultOutputWriter() {
  const { appendFileSync } = await import("node:fs")
  return (output, result) => appendFileSync(output, `action=${result.action}\nbranch=${result.branch ?? ""}\ntag=${result.tag ?? ""}\npr-number=${result.prNumber ?? ""}\n`)
}

if (isMain) {
  const code = (await runCli(process.argv.slice(2))).code
  if (code !== 0) process.exit(code)
}
