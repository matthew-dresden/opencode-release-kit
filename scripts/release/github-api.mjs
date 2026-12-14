// github-api.mjs - the one GitHub REST edge of the kit's scripts: the shared
// headers, constants, page-walk, single-call wrapper (callApi: fetch, parse,
// typed refusal via the caller's makeError) and contents-API reader
// (contentsFile: decoded utf-8 or null on 404) used by the verdict gate
// (actions/verdict-gate/verdict-gate.mjs) and the release scripts
// (scripts/release/*). Stdlib only, no network of its own: every call rides
// the `get(path)` function the caller supplies (its fetch implementation is
// that module's injectable seam).
//
// The walk stops at a SHORT page (fewer than PER_PAGE entries: the last page
// by GitHub's pagination contract) or an empty or non-list page, and refuses
// typed when a full page is still arriving at MAX_PAGES - a listing that
// never ends is never truncated silently. The walk is one implementation on
// purpose: the copies here replaced diverged (a cap that fired on any
// non-empty tenth page), so the semantics live once, with the callers naming
// their own tool and error factory for the refusal lines.
//
// Errors: the caller supplies `makeError(component, problem, input, remediation)`
// (its own typed-error class in the house format
// "<tool> <component>: <problem>; input=<input>; remediation=<remediation>");
// the four arguments are the component, the problem, the SAFE input the
// refusal echoes (the failing API path), and the remediation - so every
// module keeps its own name and instanceof semantics while the wording is
// assembled here.
export const API_ROOT = "https://api.github.com"
export const API_VERSION = "2022-11-28"
export const PER_PAGE = 100
export const MAX_PAGES = 10

export const ghHeaders = (token) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": API_VERSION,
})

// callApi - the one GitHub REST call: one fetch, one JSON parse, one typed
// refusal shape. `makeError(component, problem, input, remediation)` names
// the caller's tool and error class (the same factory pattern walkPages
// uses), so the transport lives here exactly once while every module keeps
// its own error voice. The safe input a refusal echoes is the failing API
// path - never a token, never a response body.
export async function callApi({ repo, path, what, method = "GET", body, token, fetchImpl = globalThis.fetch, makeError }) {
  if (typeof fetchImpl !== "function") {
    throw makeError("api", "no fetch implementation is available", repo, "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  const options = { headers: ghHeaders(token), method }
  if (body !== undefined) options.body = JSON.stringify(body)
  let response
  try {
    response = await fetchImpl(`${API_ROOT}/repos/${repo}${path}`, options)
  } catch (error) {
    throw makeError("api", `the ${what} request failed (${error.message})`, path, "check the network and the token, then re-run")
  }
  let parsed
  try {
    parsed = await response.json()
  } catch (error) {
    throw makeError("api", `the ${what} request answered ${response.status} with an unparseable body (${error.message})`, path, "check the repository, the token scopes and the inputs, then re-run")
  }
  if (!response.ok) {
    throw makeError("api", `the ${what} request answered ${response.status} (${parsed.message ?? "no message"})`, path, "check the repository, the token scopes and the inputs, then re-run")
  }
  return parsed
}

// contentsFile - the contents-API read of one file at one ref: the decoded
// utf-8 content, or null on a 404 (the caller decides what absent means).
export async function contentsFile({ repo, path, ref, token, fetchImpl, makeError }) {
  if (typeof fetchImpl !== "function") {
    throw makeError("api", "no fetch implementation is available", repo, "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  let response
  try {
    response = await fetchImpl(`${API_ROOT}/repos/${repo}/contents/${path}?ref=${ref}`, { headers: ghHeaders(token) })
  } catch (error) {
    throw makeError("api", `the content read of ${path} failed (${error.message})`, path, "check the network and the token, then re-run")
  }
  if (response.status === 404) return null
  let parsed
  try {
    parsed = await response.json()
  } catch (error) {
    throw makeError("api", `the content read of ${path} answered ${response.status} with an unparseable body (${error.message})`, path, "check the repository and the token scopes, then re-run")
  }
  if (!response.ok) {
    throw makeError("api", `the content read of ${path} answered ${response.status} (${parsed.message ?? "no message"})`, path, "check the repository and the token scopes, then re-run")
  }
  if (parsed?.encoding !== "base64" || typeof parsed?.content !== "string") {
    throw makeError("api", `the content read of ${path} carries no base64 content`, path, "the contents API answers base64 for small files; a larger file needs the blob API in a reviewed change")
  }
  return Buffer.from(parsed.content, "base64").toString("utf8")
}

// walkPages - the paginated GET. `get(path)` answers one page's JSON body;
// `pick(body)` extracts the entry array (a bare list for comments, an
// envelope's check_runs for check runs); `firstPath` already carries its
// query where the caller needs one - per_page and page are appended here so
// the pagination contract lives in one place.
export async function walkPages({ get, firstPath, what, pick = (body) => body, makeError }) {
  const collected = []
  let lastPath = firstPath
  for (let page = 1; ; page += 1) {
    lastPath = `${firstPath}${firstPath.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`
    const body = await get(lastPath)
    const entries = pick(body)
    if (!Array.isArray(entries) || entries.length === 0) break
    collected.push(...entries)
    if (entries.length < PER_PAGE) break
    if (page === MAX_PAGES) {
      throw makeError("api", `the ${what} listing did not end within ${MAX_PAGES} pages`, lastPath, "the listing outran the walk cap; narrow the query or raise the cap in a reviewed change, never truncate")
    }
  }
  return collected
}
