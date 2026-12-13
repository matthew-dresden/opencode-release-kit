// tag-release.mjs - the immutable-tag executor of the kit: a release tag is
// created ONCE. An existing tag at the SAME commit sha is an idempotent
// no-op (a re-run after a partial release), and moving an existing tag to
// another sha is a typed refusal - tags are immutable release coordinates,
// never rewritten. The tag shape is the estate release-tag grammar: a
// required prefix (the scope's own, e.g. "v" or "ansible/v"), then strict
// MAJOR.MINOR.PATCH with no leading zeros and no suffix. The GitHub ref
// calls go through an injected fetch (the default is global fetch, node >=
// 20); no git runs here, no shell, no sleeps.
//
// Pure planning + one I/O edge, typed errors in the house format
// "tag-release <component>: <problem>; input=<input>; remediation=<remediation>".
// Components: tag-parse, sha, tag-immutable, api, token.

import { pathToFileURL } from "node:url"

import { ghHeaders } from "./github-api.mjs"

const SHA_PATTERN = /^[0-9a-f]{40}$/
const COMPONENT = /^(0|[1-9]\d*)$/

// Typed error: names the component, the failing input, and the remediation.
export class TagReleaseError extends Error {
  constructor(component, problem, input, remediation) {
    super(`tag-release ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "TagReleaseError"
    this.component = component
  }
}

// TAG_PREFIX_PATTERN - a release tag with a REQUIRED prefix that ends in
// "v" (the house convention: the repo prefix is "v", scope prefixes are
// "<scope>/v"), then strict semver: no leading zeros, no suffix. Exported so
// a caller can validate tag shapes without planning.
export const TAG_PREFIX_PATTERN = /^[A-Za-z0-9./-]*v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

const checkTag = (tag) => {
  if (typeof tag !== "string" || TAG_PREFIX_PATTERN.test(tag) === false) {
    throw new TagReleaseError("tag-parse", "the tag is not <prefix>vMAJOR.MINOR.PATCH (strict semver, no leading zeros, no suffix)", String(tag), "plan the tag with scripts/release/conventional-commit.mjs planFromTitle (or its CLI: --title/--current-version/--tag-prefix), never by hand")
  }
  return tag
}

const checkSha = (sha) => {
  if (typeof sha !== "string" || SHA_PATTERN.test(sha) === false) {
    throw new TagReleaseError("sha", "the commit sha is not a full 40-hex commit sha", String(sha), "pass the merge commit's full sha (a short sha or a ref name is refused: a release tag points at exactly one commit)")
  }
  return sha
}

// tagExists - whether the tag ref already exists (an existingRefSha other
// than null/undefined means it does). Pure shape check over the value the
// executor reads from the refs API.
export function tagExists(existingRefSha, tag) {
  checkTag(tag)
  return existingRefSha !== null && existingRefSha !== undefined
}

// planTag - the pure decision: create (the ref does not exist) or noop (the
// ref exists and already points at the wanted sha). Moving an existing tag
// to another sha throws the typed tag-immutable refusal - this is the whole
// point of the module: a release tag is never rewritten.
export function planTag({ tag, sha, existingRefSha }) {
  checkTag(tag)
  checkSha(sha)
  if (existingRefSha !== null && existingRefSha !== undefined) {
    if (existingRefSha !== sha) {
      throw new TagReleaseError(
        "tag-immutable",
        `the tag already exists at ${String(existingRefSha).slice(0, 12)} and must not be moved to ${String(sha).slice(0, 12)} (tags are immutable release coordinates)`,
        tag,
        "release the new commit under a NEW version (bump again); fixing the release contents means a new release, never a moved tag",
      )
    }
    return { action: "noop", tag, sha }
  }
  return { action: "create", tag, sha }
}

// the CLI: dry-run by default (the plan is validated, nothing is written to
// GitHub); --execute performs the create against the API, refusing to move
// an existing tag. The token comes from the RELEASE_KIT_TOKEN environment
// (never an argv), typed refusals on stderr with exit 1.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const argv = process.argv.slice(2)
  const value = (flag) => {
    const at = argv.indexOf(flag)
    return at === -1 || at + 1 >= argv.length ? undefined : argv[at + 1]
  }
  try {
    const repo = value("--repo")
    const tag = value("--tag")
    const sha = value("--sha")
    checkTag(tag)
    checkSha(sha)
    if (argv.includes("--execute")) {
      if (!process.env.RELEASE_KIT_TOKEN) {
        throw new TagReleaseError("token", "the RELEASE_KIT_TOKEN environment is empty (--execute writes to the GitHub API)", "export RELEASE_KIT_TOKEN (a token with contents read/write on refs for the repository); the dry run needs no token")
      }
      const result = await createTagRef({ repo, tag, sha, token: process.env.RELEASE_KIT_TOKEN, fetchImpl: globalThis.fetch })
      console.log(`tag-release: OK (${result.action} ${result.tag} at ${result.sha.slice(0, 12)})`)
    } else {
      console.log(`tag-release: OK (dry run; the tag ${tag} is a valid release tag${sha ? ` for ${sha.slice(0, 12)}` : ""}; re-run with --execute to create it)`)
    }
  } catch (error) {
    console.error(error instanceof TagReleaseError ? error.message : `tag-release input: ${error.message}; input=(see the README usage section); remediation=pass --repo, --tag and --sha`)
    process.exit(1)
  }
}

// createTagRef - the executor: reads the current ref (404 = does not exist),
// plans, and on create POSTs refs/tags/<tag> at the sha. The noop path makes
// the second call of an idempotent re-run safe. The fetch implementation is
// an injectable seam; the default is global fetch.
export async function createTagRef({ repo, tag, sha, token, fetchImpl = globalThis.fetch }) {
  checkTag(tag)
  checkSha(sha)
  if (typeof fetchImpl !== "function") {
    throw new TagReleaseError("api", "no fetch implementation is available", repo, "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  const call = async (path, what, options) => {
    let response
    try {
      response = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, { headers: ghHeaders(token), ...options })
    } catch (error) {
      throw new TagReleaseError("api", `the ${what} request failed (${error.message})`, path, "check the network and the token, then re-run")
    }
    let body
    try {
      body = await response.json()
    } catch (error) {
      throw new TagReleaseError("api", `the ${what} request answered ${response.status} with an unparseable body (${error.message})`, path, "check the repository, the token scopes and the commit sha, then re-run")
    }
    if (!response.ok) {
      throw new TagReleaseError("api", `the ${what} request answered ${response.status} (${body.message ?? "no message"})`, path, "check the repository, the token scopes and the commit sha, then re-run")
    }
    return body
  }
  let existingRefSha = null
  try {
    const ref = await call(`/git/ref/tags/${tag}`, "tag-ref read", { method: "GET" })
    existingRefSha = ref?.object?.sha ?? null
  } catch (error) {
    if (!/answered 404/.test(error.message)) throw error
    existingRefSha = null
  }
  const plan = planTag({ tag, sha, existingRefSha })
  if (plan.action === "noop") return plan
  await call("/git/refs", "tag-ref create", { method: "POST", body: JSON.stringify({ ref: `refs/tags/${tag}`, sha }) })
  return plan
}
