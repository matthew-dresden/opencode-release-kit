// release-notes.mjs - release-notes generation for the kit's flat
// repositories: the house changelog block built from the merged pull
// requests since the last release tag.
//
//   - one "## [<version>] - <YYYY-MM-DD>" block per release,
//   - fixed "###" sections in the order Breaking Changes, Added, Fixed,
//     Maintenance; a section appears only when it has entries,
//   - bullets are "- <PR title description> (#<number>)" (pre-merge
//     generation: the number is appended here, where the post-merge squash
//     subject of the estate's changelog writer carries its own).
//
// Section classification is the PR title through the conventional-commit
// tables (scripts/release/conventional-commit.mjs): a breaking title lands
// in Breaking Changes regardless of type, feat lands in Added, fix lands in
// Fixed, every other type lands in Maintenance. A title that is not a
// conventional-commit title is excluded from every section and reported in
// the invalid list (the pr-title CI check should have caught it; the notes
// never invent a section for one).
//
// The pure core is data in, data out: entries, versions and dates are
// inputs (no clock reads, no I/O, no console). The loader is the one I/O
// edge: it lists the merged pull requests closed strictly after a release
// tag's commit date through the GitHub REST API, walking pull pages with the
// one shared page-walk (scripts/release/github-api.mjs: stop at a short or
// empty page, typed refusal at the cap - a listing that never ends is never
// truncated silently). The fetch implementation is an injectable seam; the
// default is global fetch (node >= 20). github.com only (the API base is
// not configurable; a GitHub Enterprise caller is a reviewed change).
//
// Typed errors follow the house format
// "release-notes <component>: <problem>; input=<input>; remediation=<remediation>".
// Components: version-parse (rebranded from the shared parser), date,
// tag-ref, commit, api.

import { pathToFileURL } from "node:url"

import { callApi, walkPages } from "./github-api.mjs"
import { parseConventionalCommit, parseVersion } from "./conventional-commit.mjs"

const SECTIONS = ["Breaking Changes", "Added", "Fixed", "Maintenance"]
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

class NotesError extends Error {
  constructor(component, problem, input, remediation) {
    super(`release-notes ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "NotesError"
    this.component = component
  }
}

const versionParseError = (error) =>
  new NotesError("version-parse", error.problem, error.input, error.remediation)

// groupNotes - the classified groups for a list of merged pull requests
// ({ number, title }). Returns { groups, invalid }: groups in the fixed
// section order (every section present, bullets possibly empty), invalid the
// numbers whose titles the conventional-commit parser refused.
export function groupNotes(entries) {
  const buckets = new Map(SECTIONS.map((section) => [section, []]))
  const invalid = []
  for (const entry of entries ?? []) {
    const parsed = parseConventionalCommit(entry?.title)
    if (!parsed.valid) {
      invalid.push(entry.number)
      continue
    }
    const section = parsed.breaking ? "Breaking Changes" : parsed.type === "feat" ? "Added" : parsed.type === "fix" ? "Fixed" : "Maintenance"
    buckets.get(section).push(`- ${parsed.description} (#${entry.number})`)
  }
  return { groups: SECTIONS.map((section) => ({ section, bullets: buckets.get(section) })), invalid }
}

// buildReleaseNotes - one dated block for one version.
export function buildReleaseNotes({ version, date, entries }) {
  try {
    parseVersion(version)
  } catch (error) {
    throw versionParseError(error)
  }
  if (typeof date !== "string" || !DATE_PATTERN.test(date)) {
    throw new NotesError("date", "the release date is not YYYY-MM-DD", String(date ?? null), "pass the release date explicitly (the pure core never reads a clock)")
  }
  // the block is format-only: invalid titles are excluded here and reported
  // by groupNotes' invalid list (the CLI surfaces them; the changelog never
  // invents a section for one)
  const { groups } = groupNotes(entries)
  const lines = [`## [${version}] - ${date}`]
  for (const group of groups) {
    if (group.bullets.length === 0) continue
    lines.push("", `### ${group.section}`, "", ...group.bullets)
  }
  return lines.join("\n")
}

// prependChangelog - the house changelog shape: one "# Changelog" H1, the
// newest "## [version] - date" block directly below it. A changelog without
// the H1 is seeded: H1, blank line, block, then the previous content.
export function prependChangelog(existing, block) {
  const text = typeof existing === "string" ? existing : ""
  if (text.trim() === "") return `# Changelog\n\n${block}`
  const first = text.indexOf("\n")
  const head = (first === -1 ? text : text.slice(0, first)).trim()
  const rest = first === -1 ? "" : text.slice(first + 1).replace(/^\n+/, "")
  if (/^#\s+Changelog$/.test(head)) {
    return rest === "" ? `${head}\n\n${block}` : `${head}\n\n${block}\n\n${rest}`
  }
  return `# Changelog\n\n${block}\n\n${text.replace(/^\n+/, "")}`
}

// fetchMergedPullRequests - the merged pull requests of `repo` whose
// merged_at is strictly after the commit date of `sinceTag`, in API order,
// through the injected fetch. The tag must exist and resolve to a commit
// sha (a missing or odd tag is a typed refusal: notes since a tag that
// never existed are a caller bug). A lightweight tag names the commit
// directly; an ANNOTATED tag names the tag object (the ref's object.type
// is "tag"), which /commits/ refuses with 422 "No commit found for SHA"
// - the annotated tag is dereferenced once through /git/tags/ to its
// commit sha before the commit read. `sinceTag` null (the repository's
// first release) answers every merged pull request: there is no earlier
// coordinate to measure from.
export async function fetchMergedPullRequests({ repo, sinceTag, token, fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== "function") {
    throw new NotesError("api", "no fetch implementation is available", repo, "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  const makeError = (component, problem, input, remediation) => new NotesError(component, problem, input, remediation)
  const get = (path, what) => callApi({ repo, path, what, token, fetchImpl, makeError })
  let sinceDate = null
  if (sinceTag !== null && sinceTag !== undefined) {
    const tagRefRemediation = "pass a release tag of this repository (an annotated tag is dereferenced through the git/tags endpoint)"
    let ref
    try {
      ref = await get(`/git/ref/tags/${sinceTag}`, "tag-ref")
    } catch (error) {
      throw new NotesError("tag-ref", `the tag ref lookup failed (${error.message.replace(/^release-notes api: /, "")})`, sinceTag, tagRefRemediation)
    }
    let sha = ref?.object?.sha
    if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
      throw new NotesError("tag-ref", "the tag ref does not name a sha", sinceTag, tagRefRemediation)
    }
    if (ref?.object?.type === "tag") {
      // An ANNOTATED tag: the ref names the tag object, not the commit,
      // and /commits/ refuses a tag-object sha with 422 ("No commit found
      // for SHA"). Dereference the tag object once through /git/tags/ to
      // its commit sha before the commit read.
      let tagObject
      try {
        tagObject = await get(`/git/tags/${sha}`, "tag-object")
      } catch (error) {
        throw new NotesError("tag-ref", `the annotated tag dereference failed (${error.message.replace(/^release-notes api: /, "")})`, sinceTag, tagRefRemediation)
      }
      sha = tagObject?.object?.sha
      if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha) || tagObject?.object?.type === "tag") {
        throw new NotesError("tag-ref", "the annotated tag does not dereference to a commit sha", sinceTag, tagRefRemediation)
      }
    }
    const commit = await get(`/commits/${sha}`, "commit")
    sinceDate = commit?.commit?.committer?.date
    if (typeof sinceDate !== "string") {
      throw new NotesError("commit", "the tag commit carries no committer date", sinceTag, "the tag must point at a real commit of this repository")
    }
  }
  const entries = await walkPages({
    get: (path) => get(`/pulls${path}`, "pulls"),
    firstPath: "?state=closed&sort=created&direction=desc",
    what: "pull",
    // the safe input of a walk refusal is the failing API path (the repo
    // name is not an input here); the remediation text is the walk's own
    makeError: (component, problem, input, remediation) => new NotesError(component, problem, input, remediation),
  })
  return entries
    .filter((entry) => {
      if (entry?.merged_at === null || entry?.merged_at === undefined) return false
      return sinceDate === null || entry.merged_at > sinceDate
    })
    .map((entry) => ({ number: entry.number, title: entry.title }))
}

// the CLI: notes from a PR-list JSON file ([{ number, title }]) plus an
// explicit version and date (the pure core never reads a clock or the
// network), or - fetch mode - the merged pull requests read through the API
// with --repo (and --since-tag, whose EMPTY value means "every merged pull
// request": the repository's first release writes an empty previous-tag
// output, so the workflow's quoted "$PREVIOUS_TAG" arrives here as ""; the
// empty value is coerced to the loader's null at this edge and never
// reaches the API as a tag name). --out names the file the block is written
// to; with --changelog the house file is rewritten with the block
// prepended. Typed refusals on stderr with exit 1.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
export async function runCli(argv, { fetchImpl = globalThis.fetch, token = process.env.RELEASE_KIT_TOKEN, readFile, writeFile } = {}) {
  // The default file edges bind node:fs lazily (one await at CLI start) and
  // then call the sync functions: file mode feeds JSON.parse directly, so a
  // Promise-shaped content would be a caller-visible bug.
  ;({ readFile, writeFile } = await fileEdges(readFile, writeFile))
  const value = (flag) => {
    const at = argv.indexOf(flag)
    return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
  }
  try {
    const repo = value("--repo")
    const version = value("--version")
    const date = value("--date")
    let entries
    if (repo !== undefined) {
      if (!token) {
        throw new NotesError("token", "the RELEASE_KIT_TOKEN environment is empty (fetch mode reads the merged pull requests through the API)", "(the RELEASE_KIT_TOKEN environment)", "export RELEASE_KIT_TOKEN (a token with contents read on the repository); file mode needs no token")
      }
      const sinceTagRaw = value("--since-tag")
      entries = await fetchMergedPullRequests({ repo, sinceTag: sinceTagRaw === undefined || sinceTagRaw === "" ? null : sinceTagRaw, token, fetchImpl })
    } else {
      entries = JSON.parse(readFile(value("--prs-file") ?? "", "utf-8"))
    }
    const block = buildReleaseNotes({ version, date, entries })
    const out = value("--out")
    const changelog = value("--changelog")
    if (out !== undefined) {
      writeFile(out, block)
      process.stdout.write(`release-notes: OK (${out} carries the ${version} block)\n`)
    } else if (changelog === undefined) {
      process.stdout.write(`${block}\n`)
    } else {
      writeFile(changelog, prependChangelog(readFile(changelog, "utf-8"), block))
      process.stdout.write(`release-notes: OK (${changelog} carries the new block on top)\n`)
    }
    return { code: 0, stdout: "", stderr: "" }
  } catch (error) {
    const line = error instanceof NotesError ? error.message : `release-notes input: ${error.message}; input=(see the README usage section); remediation=pass --repo (fetch mode) or --prs-file (file mode), --version and --date`
    process.stderr.write(`${line}\n`)
    return { code: 1, stdout: "", stderr: `${line}\n` }
  }
}

// node:fs binds lazily so importing the module stays free of I/O bindings
// (the modules' convention); the CLI's one await resolves it once per run.
let nodeFs = null
async function fileEdges(readFile, writeFile) {
  if (readFile !== undefined && writeFile !== undefined) return { readFile, writeFile }
  nodeFs ??= await import("node:fs")
  return {
    readFile: readFile ?? ((path, encoding) => nodeFs.readFileSync(path, encoding)),
    writeFile: writeFile ?? ((path, content) => nodeFs.writeFileSync(path, content)),
  }
}

if (isMain) {
  const code = (await runCli(process.argv.slice(2))).code
  if (code !== 0) process.exit(code)
}
