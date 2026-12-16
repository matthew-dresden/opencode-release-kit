// staging-cleanup.mjs - the staging-ref cleanup path: the deletion of a ref
// under refs/staging/** through the GitHub REST API. The tool is scoped to
// the staging namespace by construction (anything outside refs/staging/** is
// the typed ref-parse refusal, checked before any call can fire), because a
// cleanup that can name its own target is a footgun.
//
// Token handling is UNCONDITIONAL, never a silent skip: --execute reads the
// GH_TOKEN environment first and, when it is truly absent, refuses typed with
// the exact env fix and exit 1 (the 2026-12-16 production defect: the
// cleanup path failed on a missing GH_TOKEN while every other path had one).
// The dry run writes nothing and needs no token (the tag-release precedent);
// it says exactly what --execute would do, so an accidental dry run is loud
// in the log, not silent in effect.
//
// The executor is idempotent the way the release creator is: a 404 (the ref
// is already gone) is the "absent" noop, not an error, so a re-run of a
// partial cleanup converges.
//
// Typed errors follow the house format
// "staging-cleanup <component>: <problem>; input=<input>; remediation=<remediation>".
// Components: input, ref-parse, token, api.

import { pathToFileURL } from "node:url"

import { API_ROOT, ghHeaders } from "./github-api.mjs"

export class StagingCleanupError extends Error {
  constructor(component, problem, input, remediation) {
    super(`staging-cleanup ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "StagingCleanupError"
    this.component = component
    this.problem = problem
    this.input = input
    this.remediation = remediation
  }
}

// The staging-ref grammar: "staging/<name>" or "refs/staging/<name>", the
// name one or more slash-separated segments of [A-Za-z0-9][A-Za-z0-9._-]* -
// no empty segments, no dot segments, no leading or trailing slash.
const STAGING_REF = /^staging\/([A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*)$/

// parseStagingRef - the grammar check and normalization: the answer's `ref`
// is the full API form "refs/staging/<name>".
export function parseStagingRef(ref) {
  if (typeof ref !== "string" || STAGING_REF.test(ref.replace(/^refs\//, "")) === false) {
    throw new StagingCleanupError("ref-parse", "the ref is not a staging ref (refs/staging/<name>)", String(ref ?? null), "pass a staging ref (staging/<name> or refs/staging/<name>) - the cleanup deletes only under refs/staging/**")
  }
  const full = `refs/staging/${ref.replace(/^refs\//, "").slice("staging/".length)}`
  return { ref: full }
}

// deleteStagingRef - the executor: one DELETE on the ref, 204 = deleted,
// 404 = already absent (the idempotent noop). The token is a required,
// non-empty string at the core too (the CLI reads it from GH_TOKEN).
export async function deleteStagingRef({ repo, ref, token, fetchImpl = globalThis.fetch }) {
  const { ref: fullRef } = parseStagingRef(ref)
  if (typeof token !== "string" || token === "") {
    throw new StagingCleanupError("token", "the token is empty (deleting a staging ref writes to the GitHub API)", "(the token argument)", "pass the token - on the CLI it rides the GH_TOKEN environment")
  }
  if (typeof fetchImpl !== "function") {
    throw new StagingCleanupError("api", "no fetch implementation is available", repo, "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  const path = `/repos/${repo}/git/refs/${fullRef}`
  let response
  try {
    response = await fetchImpl(`${API_ROOT}${path}`, { headers: ghHeaders(token), method: "DELETE" })
  } catch (error) {
    throw new StagingCleanupError("api", `the ref delete request failed (${error.message})`, path, "check the network and the token, then re-run")
  }
  if (response.status === 204) {
    return { action: "deleted", ref: fullRef }
  }
  if (response.status === 404) {
    return { action: "absent", ref: fullRef }
  }
  let message = "no message"
  try {
    const parsed = await response.json()
    message = parsed?.message ?? "no message"
  } catch {
    message = "an unparseable body"
  }
  throw new StagingCleanupError("api", `the ref delete request answered ${response.status} (expected 204; ${message})`, path, "check the repository, the token scopes and the ref, then re-run")
}

// the CLI: the staging-ref cleanup step. Dry-run by default (no token, no
// call, one line saying what --execute would do); --execute deletes and
// rides the GH_TOKEN environment - unconditionally required, the typed
// refusal with the exact env fix when truly absent, never a silent skip.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
export async function runCli(argv, { fetchImpl = globalThis.fetch, env = process.env, writeOutputFile } = {}) {
  const value = (flag) => {
    const at = argv.indexOf(flag)
    return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
  }
  try {
    const repo = value("--repo")
    const ref = value("--ref")
    const output = value("--output")
    const execute = argv.includes("--execute")
    if (repo === undefined || ref === undefined) {
      throw new StagingCleanupError("input", "a required argument is missing (--repo, --ref)", "(arguments)", "pass --repo OWNER/REPO --ref staging/<name> and, for the real delete, --execute")
    }
    const { ref: fullRef } = parseStagingRef(ref)
    if (!execute) {
      const line = `would delete ${fullRef} (dry run; pass --execute to delete)`
      process.stdout.write(`${line}\n`)
      return { code: 0, stdout: `${line}\n`, stderr: "" }
    }
    const token = env.GH_TOKEN
    if (typeof token !== "string" || token === "") {
      throw new StagingCleanupError("token", "the GH_TOKEN environment is empty (deleting a staging ref writes to the GitHub API)", "(the GH_TOKEN environment)", "export GH_TOKEN (a token with contents read/write on the repository)")
    }
    const result = await deleteStagingRef({ repo, ref: fullRef, token, fetchImpl })
    const line = result.action === "deleted" ? `deleted ${fullRef}` : `absent ${fullRef} (nothing to delete)`
    process.stdout.write(`${line}\n`)
    if (output !== undefined) {
      const writer = writeOutputFile ?? (await defaultOutputWriter())
      writer(output, `deleted=${result.action === "deleted"}\n`)
    }
    return { code: 0, stdout: `${line}\n`, stderr: "" }
  } catch (error) {
    const line = error instanceof StagingCleanupError ? error.message : `staging-cleanup input: ${error.message}; input=(see the README usage section); remediation=pass --repo OWNER/REPO --ref staging/<name> [--execute] [--output FILE]`
    process.stderr.write(`${line}\n`)
    return { code: 1, stdout: "", stderr: `${line}\n` }
  }
}

async function defaultOutputWriter() {
  const { appendFileSync } = await import("node:fs")
  return (output, text) => appendFileSync(output, text)
}

if (isMain) {
  const code = (await runCli(process.argv.slice(2))).code
  if (code !== 0) process.exit(code)
}
