// github-api.mjs - the one GitHub REST edge of the kit's scripts: the shared
// headers, constants and page-walk used by the verdict gate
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
export const API_VERSION = "2022-11-28"
export const PER_PAGE = 100
export const MAX_PAGES = 10

export const ghHeaders = (token) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": API_VERSION,
})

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
