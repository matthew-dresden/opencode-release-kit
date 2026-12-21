// release-branch.mjs - the release-branch publisher of the kit's release
// workflow: the git-facing equivalent of the sibling repositories'
// publish_release_branch machinery, rebuilt on the REST API so no git, no
// shell and no checkout ever run (the release automation checks out no
// caller code).
//
//   - branch absent: one commit on top of the base ref, the branch ref
//     created at it (nothing to write is the typed nothing-to-release
//     refusal when the files already equal the base's contents);
//   - branch present: one commit whose TREE is always the base ref's tree
//     plus the release files - never the stale tip's tree - and whose
//     parents are the remote tip, then the base ref (one parent when the
//     tip already is the base); the update is a fast-forward by construction
//     and the ref is PATCHed, never force-moved;
//   - a tip that already carries exactly the given file contents is the
//     read-only noop of an idempotent re-run ONLY when it was written
//     against the current base (it is the base itself, or the base is one of
//     its parents); a tip that carries the files but was cut before the
//     base moved has a stale tree and is refreshed like any other;
//   - the ref is re-read after the patch: a tip that no longer points at the
//     new commit is the typed race refusal (a lost update never passes
//     silently).
//
// Why the tree comes from the base: a release pull request is diffed from
// its merge base with the base branch, and its squash merge takes the
// head's tree. The refreshed commit names the base tip as a parent, so that
// merge base is the base tip itself - a tree built from the older release
// tip would show (and merge) every path as the older main had it, reverting
// whatever reached the base after the release branch was cut. Built from
// the base tip, the pull request's diff and its squash merge are exactly
// the release files.
//
// Every call rides the injected fetch (the default is global fetch,
// node >= 20). github.com only (the API base is not configurable; a GitHub
// Enterprise caller is a reviewed change).
//
// Typed errors follow the house format
// "release-branch <component>: <problem>; input=<input>; remediation=<remediation>".
// Components: branch, files, api, nothing-to-release, race, signature.

import { pathToFileURL } from "node:url"

import { prepareSignedCommit, validateSigningConfig } from "./commit-signing.mjs"
import { callApi, contentsFile } from "./github-api.mjs"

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
// where noop answers the existing tip's sha (a tip written against the
// current base that already carries exactly `files`). `signing` is the OPT-IN
// signed-commit configuration (scripts/release/commit-signing.mjs): when
// given, the release commit is signed - the identity and date fix the
// commit object's bytes, the SSH signature rides the POST's signature
// field, the config is validated at entry so a misconfigured signing mode
// writes nothing, and GitHub's verification verdict on the created commit
// is gated BEFORE the branch ref moves (an unverified signature is the
// typed `signature` refusal, never a silent Unverified release); when
// absent (the default), the commit POST body is byte-identical to the
// unsigned pipeline's and the verdict is never read.
export async function publishReleaseBranch({ repo, branch, baseSha, message, files, token, fetchImpl = globalThis.fetch, signing }) {
  checkBranch(branch)
  checkFiles(files)
  const signingConfig = signing === undefined || signing === null ? null : validateSigningConfig(signing)
  if (typeof baseSha !== "string" || SHA_PATTERN.test(baseSha) === false) {
    throw new ReleaseBranchError("api", "the base sha is not a full 40-hex commit sha", String(baseSha), "resolve the base branch's head through the refs API before publishing")
  }
  if (typeof fetchImpl !== "function") {
    throw new ReleaseBranchError("api", "no fetch implementation is available", repo, "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  const makeError = (component, problem, input, remediation) => new ReleaseBranchError(component, problem, input, remediation)
  const call = (path, what, { method = "GET", body } = {}) => callApi({ repo, path, what, method, body, token, fetchImpl, makeError })
  const readRef = async () => {
    try {
      const ref = await call(`/git/ref/heads/${branch}`, "branch-ref read")
      return ref?.object?.sha ?? null
    } catch (error) {
      if (/answered 404/.test(error.message)) return null
      throw error
    }
  }
  // fileContentAt - the file's content at a ref, or null when the file does
  // not exist there (the comparison below treats absent as different from
  // any content; a release never deletes files).
  const fileContentAt = (ref, path) => contentsFile({ repo, path, ref, token, fetchImpl, makeError })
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
  // isWrittenAgainst - true when the tip commit is one this module wrote
  // against `base`: the tip is the base itself, or the base is one of the
  // tip's parents (the create arm and the "tip already is the base" refresh
  // write one parent, the base; every other refresh writes the tip, then
  // the base). A commit answer without a parents list cannot be judged and
  // is the typed refusal.
  const isWrittenAgainst = async (tipSha, base) => {
    if (tipSha === base) return true
    const tip = await call(`/git/commits/${tipSha}`, "tip commit read")
    if (!Array.isArray(tip?.parents)) {
      throw new ReleaseBranchError("api", "the tip commit carries no parents list", tipSha, "check the repository and the sha, then re-run")
    }
    return tip.parents.some((parent) => parent?.sha === base)
  }
  const existingTipSha = await readRef()
  // The noop / nothing-to-release checks read only: a re-run that would
  // write identical content writes nothing at all.
  const compareRef = existingTipSha ?? baseSha
  if (await contentsEqualAt(compareRef)) {
    if (existingTipSha === null) {
      throw new ReleaseBranchError(
        "nothing-to-release",
        "the release files already equal the base's contents: there is nothing to release",
        branch,
        "the release PR only opens when the release content changes; a caller computing no change must not publish",
      )
    }
    // The tip carries the release files. Leaving it in place is right only
    // when its tree is also the current base's tree plus them, which holds
    // for every tip THIS publisher writes against the current base: each of
    // its commits names the base it was built from among its parents and
    // carries that base's tree plus the release files. A tip cut before the
    // base moved, or one a hand commit extended past a correct tip (the
    // base is then a grandparent, not a parent), is refreshed below like
    // any other stale tip.
    if (await isWrittenAgainst(existingTipSha, baseSha)) return { action: "noop", branch, commitSha: existingTipSha }
  }
  // The tree ALWAYS grows from the base commit's tree, never from the
  // existing tip's (the header says why). The tip's tree is not even read.
  const baseTree = await commitTreeOf(baseSha, "base commit read")
  const blobShas = []
  for (const file of files) {
    const blob = await call("/git/blobs", "blob create", { method: "POST", body: { content: file.content, encoding: "utf-8" } })
    blobShas.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha })
  }
  const newTree = await call("/git/trees", "tree create", { method: "POST", body: { base_tree: baseTree, tree: blobShas } })
  // Parents, deliberately: the existing tip FIRST, the base SECOND (just
  // the base when there is no tip or the tip already is the base). The tip
  // stays the first parent so the ref update below is a fast-forward by
  // construction - the ref is never force-moved, and GitHub refuses a
  // non-fast-forward PATCH. The base is the second parent so the base tip
  // is an ancestor of the refreshed head: that is what makes the pull
  // request's three-dot diff and its squash merge measure from the current
  // base tip instead of from wherever the release branch was cut. A commit
  // parented on the base alone could only displace the tip with a forced
  // ref move.
  const parents = existingTipSha === null || existingTipSha === baseSha ? [baseSha] : [existingTipSha, baseSha]
  // With signing on, the commit body carries the identity and the SSH
  // signature over the object text GitHub reconstructs from exactly these
  // fields (scripts/release/commit-signing.mjs); with signing off, the
  // body stays the unsigned pipeline's exact shape.
  const commitBody = signingConfig === null ? { message, tree: newTree.sha, parents } : (await prepareSignedCommit({ signing: signingConfig, tree: newTree.sha, parents, message })).commitBody
  const commit = await call("/git/commits", "commit create", { method: "POST", body: commitBody })
  const newSha = commit.sha
  if (typeof newSha !== "string" || SHA_PATTERN.test(newSha) === false) {
    throw new ReleaseBranchError("api", "the created commit carries no usable sha", String(newSha), "check the repository and the token scopes, then re-run")
  }
  // With signing on, a 2xx is not success: GitHub answers the commit's
  // verification verdict in the same response, and an unregistered key or a
  // mismatched RELEASE_SIGNING_EMAIL would otherwise release silently as an
  // Unverified commit. The refusal fires BEFORE the branch ref is written,
  // so nothing ever points at an unverified commit; with signing off the
  // field is never read (the unsigned pipeline is untouched).
  if (signingConfig !== null) {
    const verification = commit.verification
    if (verification?.verified !== true) {
      throw new ReleaseBranchError(
        "signature",
        `GitHub does not verify the signed release commit (reason=${JSON.stringify(verification?.reason ?? "no verification verdict in the response")})`,
        branch,
        "the SSH signing key must be registered as a verified Signing Key on the commit identity's account (a user account whose verified email is RELEASE_SIGNING_EMAIL; a GitHub App cannot hold signing keys), then re-run the release job",
      )
    }
  }
  if (existingTipSha === null) {
    await call("/git/refs", "branch-ref create", { method: "POST", body: { ref: `refs/heads/${branch}`, sha: newSha } })
    return { action: "created", branch, commitSha: newSha }
  }
  // force is never set: the update is a fast-forward by construction (the
  // new commit's first parent is the tip). The re-read below is the
  // lost-race check the plain push's lease would give.
  await call(`/git/refs/heads/${branch}`, "branch-ref update", { method: "PATCH", body: { sha: newSha, force: false } })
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
