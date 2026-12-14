// release-branch.mjs - the release-branch publisher of the kit's release
// workflow: the git-facing equivalent of the sibling repositories'
// publish_release_branch machinery, rebuilt on the REST API so no git, no
// shell and no checkout ever run (the release automation checks out no
// caller code).
//
//   - branch absent: one commit on top of the base ref, the branch ref
//     created at it (nothing to write is the typed nothing-to-release
//     refusal when the files already equal the base's contents);
//   - branch present: one commit on top of the remote tip, carrying the base
//     ref as a second parent (deduplicated when the tip already is the
//     base) - the update is a fast-forward by construction and the ref is
//     PATCHed, never force-moved;
//   - the ref is re-read after the patch: a tip that no longer points at the
//     new commit is the typed race refusal (a lost update never passes
//     silently);
//   - a tip that already carries exactly the given file contents is the noop
//     of an idempotent re-run: reads only, nothing is written.
//
// Every call rides the injected fetch (the default is global fetch,
// node >= 20). github.com only (the API base is not configurable; a GitHub
// Enterprise caller is a reviewed change).
//
// Typed errors follow the house format
// "release-branch <component>: <problem>; input=<input>; remediation=<remediation>".
// Components: branch, files, api, nothing-to-release, race.

import { pathToFileURL } from "node:url"

import { ghHeaders } from "./github-api.mjs"

const BRANCH_PATTERN = /^(?!-)[^\s~^:?*[\\\x00-\x1f]{1,200}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/

// Typed error: names the component, the failing input, and the remediation.
export class ReleaseBranchError extends Error {
  constructor(component, problem, input, remediation) {
    super(`release-branch ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "ReleaseBranchError"
    this.component = component
    this.problem = problem
    this.input = input
    this.remediation = remediation
  }
}

const checkBranch = (branch) => {
  if (typeof branch !== "string" || BRANCH_PATTERN.test(branch) === false || branch.endsWith(".lock") || branch.includes("@{")) {
    throw new ReleaseBranchError("branch", "the branch name is not a usable git ref name", String(branch), "pass the release branch as <branch-prefix><tag>, e.g. release/v1.3.0")
  }
  return branch
}

const checkFiles = (files) => {
  if (!Array.isArray(files) || files.length === 0 || files.some((file) => typeof file?.path !== "string" || typeof file?.content !== "string")) {
    throw new ReleaseBranchError("files", "the release content is not a list of { path, content } with at least one entry", JSON.stringify(Array.isArray(files) ? files.map((file) => file?.path) : files), "the release PR builds package.json and CHANGELOG.md; an empty list is a caller bug")
  }
  return files
}

// publishReleaseBranch - the executor. `files` are the release's full file
// contents; the branch carries them on top of the base's other files.
// Returns { action: "created" | "updated" | "noop", branch, commitSha }
// where noop answers the existing tip's sha.
export async function publishReleaseBranch({ repo, branch, baseSha, message, files, token, fetchImpl = globalThis.fetch }) {
  checkBranch(branch)
  checkFiles(files)
  if (typeof baseSha !== "string" || SHA_PATTERN.test(baseSha) === false) {
    throw new ReleaseBranchError("api", "the base sha is not a full 40-hex commit sha", String(baseSha), "resolve the base branch's head through the refs API before publishing")
  }
  if (typeof fetchImpl !== "function") {
    throw new ReleaseBranchError("api", "no fetch implementation is available", repo, "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  const call = async (path, what, options) => {
    let response
    try {
      response = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, { headers: ghHeaders(token), ...options })
    } catch (error) {
      throw new ReleaseBranchError("api", `the ${what} request failed (${error.message})`, path, "check the network and the token, then re-run")
    }
    let body
    try {
      body = await response.json()
    } catch (error) {
      throw new ReleaseBranchError("api", `the ${what} request answered ${response.status} with an unparseable body (${error.message})`, path, "check the repository, the token scopes and the shas, then re-run")
    }
    if (!response.ok) {
      throw new ReleaseBranchError("api", `the ${what} request answered ${response.status} (${body.message ?? "no message"})`, path, "check the repository, the token scopes and the shas, then re-run")
    }
    return body
  }
  const readRef = async () => {
    try {
      const ref = await call(`/git/ref/heads/${branch}`, "branch-ref read", { method: "GET" })
      return ref?.object?.sha ?? null
    } catch (error) {
      if (/answered 404/.test(error.message)) return null
      throw error
    }
  }
  // fileContentAt - the file's content at a ref, or null when the file does
  // not exist there (the comparison below treats absent as different from
  // any content; a release never deletes files).
  const fileContentAt = async (ref, path) => {
    let response
    try {
      response = await fetchImpl(`https://api.github.com/repos/${repo}/contents/${path}?ref=${ref}`, { headers: ghHeaders(token) })
    } catch (error) {
      throw new ReleaseBranchError("api", `the content read of ${path} failed (${error.message})`, path, "check the network and the token, then re-run")
    }
    if (response.status === 404) return null
    let body
    try {
      body = await response.json()
    } catch (error) {
      throw new ReleaseBranchError("api", `the content read of ${path} answered ${response.status} with an unparseable body (${error.message})`, path, "check the repository and the token scopes, then re-run")
    }
    if (!response.ok) {
      throw new ReleaseBranchError("api", `the content read of ${path} answered ${response.status} (${body.message ?? "no message"})`, path, "check the repository and the token scopes, then re-run")
    }
    if (body?.encoding !== "base64" || typeof body?.content !== "string") {
      throw new ReleaseBranchError("api", `the content read of ${path} carries no base64 content`, path, "the contents API answers base64 for small files; a larger file needs the blob API in a reviewed change")
    }
    return Buffer.from(body.content, "base64").toString("utf8")
  }
  const contentsEqualAt = async (ref) => {
    for (const file of files) {
      if ((await fileContentAt(ref, file.path)) !== file.content) return false
    }
    return true
  }
  const commitTreeOf = async (sha, what) => {
    const commit = await call(`/git/commits/${sha}`, what, { method: "GET" })
    const tree = commit?.tree_sha ?? commit?.tree?.sha
    if (typeof tree !== "string" || SHA_PATTERN.test(tree) === false) {
      throw new ReleaseBranchError("api", "the commit carries no tree sha", sha, "check the repository and the sha, then re-run")
    }
    return tree
  }
  const existingTipSha = await readRef()
  // The noop / nothing-to-release checks read only: a re-run that would
  // write identical content writes nothing at all.
  const compareRef = existingTipSha ?? baseSha
  if (await contentsEqualAt(compareRef)) {
    if (existingTipSha !== null) return { action: "noop", branch, commitSha: existingTipSha }
    throw new ReleaseBranchError(
      "nothing-to-release",
      "the release files already equal the base's contents: there is nothing to release",
      branch,
      "the release PR only opens when the release content changes; a caller computing no change must not publish",
    )
  }
  const baseForTree = existingTipSha === null ? await commitTreeOf(baseSha, "base commit read") : await commitTreeOf(existingTipSha, "tip commit read")
  const blobShas = []
  for (const file of files) {
    const blob = await call("/git/blobs", "blob create", { method: "POST", body: JSON.stringify({ content: file.content, encoding: "utf-8" }) })
    blobShas.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha })
  }
  const newTree = await call("/git/trees", "tree create", { method: "POST", body: JSON.stringify({ base_tree: baseForTree, tree: blobShas }) })
  const parents = existingTipSha === null ? [baseSha] : existingTipSha === baseSha ? [existingTipSha] : [existingTipSha, baseSha]
  const commit = await call("/git/commits", "commit create", { method: "POST", body: JSON.stringify({ message, tree: newTree.sha, parents }) })
  const newSha = commit.sha
  if (typeof newSha !== "string" || SHA_PATTERN.test(newSha) === false) {
    throw new ReleaseBranchError("api", "the created commit carries no usable sha", String(newSha), "check the repository and the token scopes, then re-run")
  }
  if (existingTipSha === null) {
    await call("/git/refs", "branch-ref create", { method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: newSha }) })
    return { action: "created", branch, commitSha: newSha }
  }
  // force is never set: the update is a fast-forward by construction (the
  // new commit's parents name the tip). The re-read below is the lost-race
  // check the plain push's lease would give.
  await call(`/git/refs/heads/${branch}`, "branch-ref update", { method: "PATCH", body: JSON.stringify({ sha: newSha, force: false }) })
  const reread = await readRef()
  if (reread !== newSha) {
    throw new ReleaseBranchError(
      "race",
      `the branch ref moved during the update (it reads ${String(reread).slice(0, 12)}, not the new ${newSha.slice(0, 12)})`,
      branch,
      "another writer updated the branch between the read and the patch; re-run the release job (the next run recomputes and fast-forwards)",
    )
  }
  return { action: "updated", branch, commitSha: newSha }
}

// the CLI is intentionally absent: the release-branch publish is a step of
// the release-PR orchestrator (scripts/release/release-pr.mjs), which owns
// the workflow's argv surface. Nothing here reads process.argv.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  process.stderr.write("release-branch input: this module is a library of scripts/release/release-pr.mjs; input=(no CLI); remediation=run scripts/release/release-pr.mjs\n")
  process.exit(1)
}
