// verdict-gate.mjs - the machine check of the kit's dual-gate merge
// discipline: a pull request merges only when a registered verdict marker
// comment on the pull request, authored by the ONE declared writer, attests
// the pull request's CURRENT head sha AND every required check of that head
// has concluded success. Green CI alone is never a merge verdict.
//
// The marker contract (what the declared writer posts): a comment whose body
// contains the marker string and the full 40-hex head sha the verdict
// attests, anywhere in the body (prose around both is fine). The writer's
// LATEST marker comment wins, so a re-reviewed head gets a fresh marker and
// an older one never satisfies a newer head. A marker posted by any other
// login is not a verdict; it only feeds the refusal's diagnostic.
//
// The GitHub API is an injectable fetch seam (default: global fetch, node >=
// 20). Collection walks stop at a short or empty page. Typed errors follow
// the house format
// "verdict-gate <component>: <problem>; remediation=<remediation>".
// Components: inputs, api, pr-state, no-verdict-marker, marker-head-mismatch,
// check-missing, check-failed, check-pending, required-checks.
//
// Usage (composite action, actions/verdict-gate/action.yml): the step passes
// the inputs through its own env and runs
// `node "$GITHUB_ACTION_PATH/verdict-gate.mjs"`. Direct CLI:
//   VG_REPO=o/r VG_PR_NUMBER=7 VG_MARKER=... VG_WRITER=... \
//   VG_REQUIRED_CHECKS=$'test\nlint' VG_TOKEN=... node actions/verdict-gate/verdict-gate.mjs

import { pathToFileURL } from "node:url"

const API_ROOT = "https://api.github.com"
const PER_PAGE = 100
const MAX_PAGES = 10
const SHA_PATTERN = /^[0-9a-f]{40}$/
const API_VERSION = "2022-11-28"

// Typed error: names the component and the remediation (no input echo: the
// refusal quotes check names, logins and sha prefixes only, never tokens).
export class VerdictGateError extends Error {
  constructor(component, problem, remediation) {
    super(`verdict-gate ${component}: ${problem}; remediation=${remediation}`)
    this.name = "VerdictGateError"
    this.component = component
  }
}

// parseRequiredChecks - the required-check list: comma or newline separated,
// whitespace-trimmed, empty entries dropped, duplicates deduplicated in
// first-seen order. An empty result is a typed refusal (an empty gate would
// pass on CI alone, which is exactly what the discipline forbids).
export function parseRequiredChecks(input) {
  const seen = []
  for (const piece of String(input ?? "").split(/[\n,]/)) {
    const name = piece.trim()
    if (name === "") continue
    if (!seen.includes(name)) seen.push(name)
  }
  if (seen.length === 0) {
    throw new VerdictGateError("required-checks", "the required-check list is empty after parsing", "pass the checks the branch ruleset requires (comma or newline separated); a gate without required checks would pass on green CI alone")
  }
  return seen
}

// findVerdictMarker - the LAST comment authored by `writer` whose body
// contains `marker`; null when the writer posted none. Comments by any
// other login are never returned.
export function findVerdictMarker(comments, marker, writer) {
  let found = null
  for (const comment of comments ?? []) {
    if (comment?.user?.login !== writer) continue
    if (typeof comment.body !== "string" || !comment.body.includes(marker)) continue
    found = { body: comment.body, isFromWriter: true }
  }
  return found
}

const shaMentions = (body) => {
  const matches = String(body ?? "").match(/[0-9a-f]{40}/g)
  return matches ?? []
}

// checkRequiredChecks - the pure gate over the check-runs page: every
// required name must exist as a completed check run with conclusion
// "success". The first problem in the CALLER'S input order is the typed
// refusal (deterministic output for a deterministic input).
export function checkRequiredChecks(requiredChecks, checkRuns) {
  const byName = new Map()
  for (const run of checkRuns ?? []) {
    if (typeof run?.name === "string" && !byName.has(run.name)) byName.set(run.name, run)
  }
  for (const name of requiredChecks) {
    const run = byName.get(name)
    if (run === undefined) {
      throw new VerdictGateError("check-missing", `required check "${name}" has no check run on the attested head`, "confirm the check name matches the workflow's emitted check exactly (a matrix suffix is part of the name) and that the ruleset requires what this gate lists")
    }
    if (run.status !== "completed") {
      throw new VerdictGateError("check-pending", `required check "${name}" is still ${run.status} on the attested head`, "re-run the gate when the checks have concluded; a pending check is not a green check")
    }
    if (run.conclusion !== "success") {
      throw new VerdictGateError("check-failed", `required check "${name}" concluded ${run.conclusion} on the attested head`, "the checks must be green before the verdict counts; fix or re-run the failing check")
    }
  }
  return [...requiredChecks]
}

// walkPages - the paginated GET: `pick` extracts the entry array from a
// page's JSON (a bare array for comments, the envelope's check_runs for
// check runs); pages until a short page (fewer than PER_PAGE entries: the
// last page by GitHub's contract) or an empty page — capped at MAX_PAGES, a
// typed refusal (a listing that never ends is never truncated silently).
async function walkPages(get, firstPath, what, pick = (body) => body) {
  const collected = []
  for (let page = 1; ; page += 1) {
    const body = await get(`${firstPath}${firstPath.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`, what)
    const entries = pick(body)
    if (!Array.isArray(entries) || entries.length === 0) break
    collected.push(...entries)
    if (entries.length < PER_PAGE) break
    if (page === MAX_PAGES) {
      throw new VerdictGateError("api", `the ${what} listing did not end within ${MAX_PAGES} pages`, "the conversation or check list outran the walk cap; narrow the query or raise the cap in a reviewed change, never truncate")
    }
  }
  return collected
}

// runVerdictGate - the gate. Returns { head, attestedSha, verifiedChecks };
// every violation is a typed VerdictGateError thrown before any pass.
export async function runVerdictGate({ repo, pr, marker, writer, requiredChecks, token, fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== "function") {
    throw new VerdictGateError("api", "no fetch implementation is available", "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  if (typeof marker !== "string" || marker.trim() === "") {
    throw new VerdictGateError("inputs", "the marker is empty", "pass the registered marker string the declared writer posts")
  }
  if (typeof writer !== "string" || writer.trim() === "") {
    throw new VerdictGateError("inputs", "the declared writer is empty", "pass the one login whose verdict marker counts (typically the judge panel's GitHub App bot login)")
  }
  if (!/^\d+$/.test(String(pr))) {
    throw new VerdictGateError("inputs", "the pull request number is not a number", "pass the pull request number (in a pull_request workflow: github.event.pull_request.number through the step env)")
  }
  if (typeof token !== "string" || token === "") {
    throw new VerdictGateError("inputs", "the API token is empty", "pass a token with pull-request and checks read access (secrets.GITHUB_TOKEN or the app token)")
  }
  const checks = parseRequiredChecks(requiredChecks)
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": API_VERSION }
  const get = async (path, what) => {
    let response
    try {
      response = await fetchImpl(`${API_ROOT}/repos/${repo}${path}`, { headers })
    } catch (error) {
      throw new VerdictGateError("api", `the ${what} request failed (${error.message})`, "check the network and the token, then re-run")
    }
    const body = await response.json().catch(() => ({}))
    if (!response.ok) {
      throw new VerdictGateError("api", `the ${what} request answered ${response.status} (${body.message ?? "no message"})`, "check the repository, the pull request number and the token scopes, then re-run")
    }
    return body
  }

  const pull = await get(`/pulls/${pr}`, "pull-request")
  if (pull?.state !== "open" || pull?.merged_at !== null) {
    throw new VerdictGateError("pr-state", `the pull request is ${pull?.merged ? "merged" : pull?.state ?? "unknown"}, not open`, "the verdict gate guards an open pull request; a merged or closed one is past the gate")
  }
  const head = pull?.head?.sha
  if (typeof head !== "string" || !SHA_PATTERN.test(head)) {
    throw new VerdictGateError("api", "the pull request answer carries no head sha", "check the repository and the pull request number, then re-run")
  }

  const comments = await walkPages((path, what) => get(path, what), `/issues/${pr}/comments`, "comment")
  const undeclaredWriters = []
  for (const comment of comments) {
    if (typeof comment?.body === "string" && comment.body.includes(marker) && comment?.user?.login !== writer && !undeclaredWriters.includes(comment.user?.login)) {
      undeclaredWriters.push(comment.user?.login)
    }
  }
  const markerComment = findVerdictMarker(comments, marker, writer)
  if (markerComment === null) {
    const seen = undeclaredWriters.length > 0 ? ` (marker comments by undeclared writer(s) ${undeclaredWriters.map((login) => JSON.stringify(login)).join(", ")} do not count)` : ""
    throw new VerdictGateError("no-verdict-marker", `no comment by the declared writer ${JSON.stringify(writer)} carries the verdict marker${seen}`, "the judge panel posts the marker comment on the pull request from the declared writer identity; green CI alone never merges")
  }
  if (!markerComment.body.includes(head)) {
    const attested = shaMentions(markerComment.body)[0] ?? "none"
    throw new VerdictGateError("marker-head-mismatch", `the latest verdict marker attests ${attested.slice(0, 12)}, not the current head ${head.slice(0, 12)} (the head moved after the verdict)`, "re-run the judge panel on the current head so it posts a fresh marker; a stale verdict never merges")
  }

  const checkRuns = await walkPages((path, what) => get(path, what), `/commits/${head}/check-runs`, "check", (body) => body?.check_runs)
  const verifiedChecks = checkRequiredChecks(checks, checkRuns)
  return { head, attestedSha: head, verifiedChecks }
}

// the CLI the composite action runs: every input arrives through the step's
// own env (never through a workflow expression in the script text), the OK
// line and the typed refusal line go where the runner shows them, and the
// exit codes are 0 (green) and 1 (typed refusal).
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const env = process.env
  try {
    const result = await runVerdictGate({
      repo: env.VG_REPO,
      pr: env.VG_PR_NUMBER,
      marker: env.VG_MARKER,
      writer: env.VG_WRITER,
      requiredChecks: env.VG_REQUIRED_CHECKS,
      token: env.VG_TOKEN ?? env.GITHUB_TOKEN,
    })
    console.log(`verdict-gate: OK (marker by ${env.VG_WRITER} attests ${result.attestedSha.slice(0, 12)}; required checks green: ${result.verifiedChecks.join(", ")})`)
    if (env.GITHUB_OUTPUT) {
      const { appendFileSync } = await import("node:fs")
      appendFileSync(env.GITHUB_OUTPUT, `attested-sha=${result.attestedSha}\n`)
    }
  } catch (error) {
    if (error instanceof VerdictGateError) {
      console.error(error.message)
      process.exit(1)
    }
    throw error
  }
}
