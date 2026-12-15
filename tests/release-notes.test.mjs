// Behavior of scripts/release/release-notes.mjs: the pure grouping core (PR
// entries -> the house changelog block: one "## [<version>] - <date>" with
// the fixed section order Breaking Changes, Added, Fixed, Maintenance, each
// section only when non-empty, bullets "- <title> (#<number>)"), the
// changelog prepend, and the GitHub loader that lists merged pull requests
// since a tag through an injected fetch (no test reaches the network).
import assert from "node:assert/strict";
import fsSync from "node:fs";
import { describe, it } from "node:test";

import { buildReleaseNotes, fetchMergedPullRequests, groupNotes, prependChangelog } from "../scripts/release/release-notes.mjs";

const pr = (number, title) => ({ number, title });

describe("groupNotes (the fixed section order, PR titles through the conventional-commit tables)", () => {
  it("groups feat into Added, fix into Fixed, breaking into Breaking Changes and everything else into Maintenance", () => {
    const { groups, invalid } = groupNotes([
      pr(1, "feat: add export command"),
      pr(2, "fix(parser): handle empty input"),
      pr(3, "fix!: critical parse bug"),
      pr(4, "chore: tidy the tree"),
      pr(5, "feat(api): stream results"),
    ]);
    assert.deepEqual(invalid, []);
    assert.deepEqual(groups.map((group) => group.section), ["Breaking Changes", "Added", "Fixed", "Maintenance"]);
    assert.deepEqual(groups.find((group) => group.section === "Breaking Changes").bullets, ["- critical parse bug (#3)"]);
    assert.deepEqual(groups.find((group) => group.section === "Added").bullets, ["- add export command (#1)", "- stream results (#5)"]);
    assert.deepEqual(groups.find((group) => group.section === "Fixed").bullets, ["- handle empty input (#2)"]);
    assert.deepEqual(groups.find((group) => group.section === "Maintenance").bullets, ["- tidy the tree (#4)"]);
  });

  it("keeps an invalid PR title out of every section and reports its number", () => {
    const { groups, invalid } = groupNotes([pr(1, "feat: real one"), pr(2, "not conventional at all")]);
    assert.deepEqual(invalid, [2]);
    for (const group of groups) assert.ok(!group.bullets.some((line) => line.includes("#2")), group.bullets.join("|"));
  });

  it("returns empty groups and no invalid titles for an empty list", () => {
    const { groups, invalid } = groupNotes([]);
    assert.deepEqual(invalid, []);
    for (const group of groups) assert.equal(group.bullets.length, 0);
  });
});

describe("buildReleaseNotes (the house block format)", () => {
  it("renders the version header, dated, with only the non-empty sections in order", () => {
    const block = buildReleaseNotes({
      version: "1.3.0",
      date: "2026-12-12",
      entries: [pr(7, "feat: add export command"), pr(8, "fix(parser): handle empty input")],
    });
    assert.equal(block, [
      "## [1.3.0] - 2026-12-12",
      "",
      "### Added",
      "",
      "- add export command (#7)",
      "",
      "### Fixed",
      "",
      "- handle empty input (#8)",
    ].join("\n"));
  });

  it("drops empty sections and renders a bare header when nothing qualifies", () => {
    assert.equal(buildReleaseNotes({ version: "0.0.1", date: "2026-01-01", entries: [pr(1, "not conventional")] }), "## [0.0.1] - 2026-01-01");
    assert.equal(buildReleaseNotes({ version: "0.0.1", date: "2026-01-01", entries: [] }), "## [0.0.1] - 2026-01-01");
  });

  it("refuses a version that is not strict semver and a date that is not YYYY-MM-DD, typed", () => {
    assert.throws(() => buildReleaseNotes({ version: "v1.2.3", date: "2026-01-01", entries: [] }), /release-notes version-parse/);
    assert.throws(() => buildReleaseNotes({ version: "1.2.3", date: "December 12", entries: [] }), /release-notes date/);
  });
});

describe("prependChangelog (one H1, newest first directly below it)", () => {
  const existing = ["# Changelog", "", "## [1.2.0] - 2026-11-01", "", "### Added", "", "- old (#1)"].join("\n");
  const block = buildReleaseNotes({ version: "1.3.0", date: "2026-12-12", entries: [pr(7, "feat: new")] });

  it("inserts the new block between the H1 and the newest release", () => {
    assert.equal(prependChangelog(existing, block), [
      "# Changelog",
      "",
      block,
      "",
      "## [1.2.0] - 2026-11-01",
      "",
      "### Added",
      "",
      "- old (#1)",
    ].join("\n"));
  });

  it("seeds a changelog that carries no H1 yet", () => {
    assert.equal(prependChangelog("", block), `# Changelog\n\n${block}`);
  });
});

describe("fetchMergedPullRequests (the injected-fetch loader)", () => {
  const sha = "a".repeat(40);

  // The stub fetch answers, in call order: the tag ref (sha), the tag commit
  // (its committer date), then the pulls pages until an empty one.
  const stubFetch = (pages) => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      const index = calls.length - 1;
      const body = pages[index];
      if (body === undefined) throw new Error(`unexpected call ${index}: ${url}`);
      return { ok: true, status: 200, json: async () => body, headers: new Map() };
    };
    return { calls, fetchImpl };
  };

  it("lists merged pull requests closed strictly after the since tag's commit date, paginated (a full page continues, a short page ends the walk)", async () => {
    const filler = (n) => ({ number: 1000 + n, title: `feat: filler ${n}`, state: "closed", merged_at: null });
    const { calls, fetchImpl } = stubFetch([
      { object: { sha } }, // git/ref/tags/v1.2.3
      { commit: { committer: { date: "2026-11-25T00:00:00Z" } } }, // the tag commit
      [...Array.from({ length: 99 }, (_, n) => filler(n)), { number: 2, title: "feat: newer", state: "closed", merged_at: "2026-12-01T00:00:00Z" }],
      [{ number: 3, title: "docs: after", state: "closed", merged_at: "2026-12-02T00:00:00Z" }], // the short page ends the walk
    ]);
    const merged = await fetchMergedPullRequests({ repo: "matthew-dresden/opencode-release-kit", sinceTag: "v1.2.3", token: "token-123", fetchImpl });
    assert.equal(calls[0].includes("/git/ref/tags/v1.2.3"), true, calls[0]);
    assert.equal(calls[1].includes(`/commits/${sha}`), true, calls[1]);
    assert.ok(calls.slice(2).every((call) => call.includes("/pulls?")), calls.join("|"));
    assert.deepEqual(merged.map((entry) => entry.number), [2, 3], "unmerged fillers and the PR merged before the tag date are excluded");
    assert.deepEqual(merged.map((entry) => entry.title), ["feat: newer", "docs: after"]);
  });

  it("dereferences an ANNOTATED tag (the ref's object.type is 'tag', naming the tag object not the commit) through /git/tags/ before the commit read (production evidence: anthropic-multi-account v1.0.7/v1.0.8, /commits/ answered 422 'No commit found for SHA' on the tag-object sha)", async () => {
    const tagSha = "d".repeat(40);
    const commitSha = "a".repeat(40);
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (String(url).includes("/git/ref/tags/v1.0.7")) return { ok: true, status: 200, json: async () => ({ object: { sha: tagSha, type: "tag" } }) };
      if (String(url).includes(`/git/tags/${tagSha}`)) return { ok: true, status: 200, json: async () => ({ object: { sha: commitSha, type: "commit" } }) };
      if (String(url).includes("/commits/")) return { ok: true, status: 200, json: async () => ({ commit: { committer: { date: "2026-11-25T00:00:00Z" } } }) };
      if (String(url).includes("/pulls?")) return { ok: true, status: 200, json: async () => [{ number: 2, title: "feat: after the annotated tag", state: "closed", merged_at: "2026-12-01T00:00:00Z" }] };
      throw new Error(`unexpected call: ${url}`);
    };
    const merged = await fetchMergedPullRequests({ repo: "o/r", sinceTag: "v1.0.7", token: "t", fetchImpl });
    assert.equal(calls.filter((call) => call.includes("/git/ref/tags/v1.0.7")).length, 1, calls.join(" | "));
    assert.ok(calls.some((call) => call.includes(`/git/tags/${tagSha}`)), "the annotated tag is dereferenced through the git/tags endpoint; calls: " + calls.join(" | "));
    assert.ok(calls.some((call) => call.includes(`/commits/${commitSha}`)), "the commit read uses the dereferenced commit sha; calls: " + calls.join(" | "));
    assert.ok(calls.every((call) => !call.includes(`/commits/${tagSha}`)), "the tag-object sha must never reach /commits/ (422 there); calls: " + calls.join(" | "));
    assert.deepEqual(merged.map((entry) => entry.number), [2], "the PR merged after the annotated tag's commit date is listed");
  });

  it("refuses typed when the annotated tag object cannot be dereferenced to a commit (a dangling deref is never fed to /commits/)", async () => {
    const derefFailure = await fetchMergedPullRequests({
      repo: "o/r", sinceTag: "v1.0.8", token: "t",
      fetchImpl: async (url) => (String(url).includes("/git/tags/")
        ? { ok: false, status: 404, json: async () => ({ message: "Not Found" }) }
        : { ok: true, status: 200, json: async () => ({ object: { sha: "d".repeat(40), type: "tag" } }) }),
    }).then(
      () => ({ refused: false }),
      (error) => ({ refused: true, error }),
    );
    assert.equal(derefFailure.refused, true, "the failed deref must refuse, not proceed");
    assert.match(derefFailure.error.message, /^release-notes tag-ref: the annotated tag dereference failed/);
    assert.match(derefFailure.error.message, /input=v1\.0\.8/);
    const nestedTag = await fetchMergedPullRequests({
      repo: "o/r", sinceTag: "v1.0.8", token: "t",
      fetchImpl: async (url) => (String(url).includes("/git/tags/")
        ? { ok: true, status: 200, json: async () => ({ object: { sha: "e".repeat(40), type: "tag" } }) }
        : { ok: true, status: 200, json: async () => ({ object: { sha: "d".repeat(40), type: "tag" } }) }),
    }).then(
      () => ({ refused: false }),
      (error) => ({ refused: true, error }),
    );
    assert.equal(nestedTag.refused, true, "a deref that still names a tag object must refuse, not 422 at /commits/");
    assert.match(nestedTag.error.message, /^release-notes tag-ref: the annotated tag does not dereference to a commit sha/);
  });

  it("sends the token as a bearer header with the pinned api version", async () => {
    const seen = [];
    await fetchMergedPullRequests({
      repo: "o/r", sinceTag: "v1.0.0", token: "token-123",
      fetchImpl: async (url, options) => {
        seen.push({ url: String(url), options });
        const body = seen.length === 1
          ? { object: { sha: "b".repeat(40) } }
          : seen.length === 2
            ? { commit: { committer: { date: "2026-11-25T00:00:00Z" } } }
            : [];
        return { ok: true, status: 200, json: async () => body, headers: new Map() };
      },
    });
    assert.equal(seen.length >= 3, true, "ref, commit and at least one pulls page");
    assert.equal(seen[0].options.headers.Authorization, "Bearer token-123");
    assert.equal(seen[0].options.headers["X-GitHub-Api-Version"], "2022-11-28");
    assert.equal(seen[0].options.headers.Accept, "application/vnd.github+json");
  });

  it("refuses a missing tag and an api failure, typed", async () => {
    await assert.rejects(
      () => fetchMergedPullRequests({ repo: "r/x", sinceTag: "v9.9.9", token: "t", fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }) }),
      /release-notes tag-ref:.*v9\.9\.9/,
    );
    await assert.rejects(
      () => fetchMergedPullRequests({
        repo: "r/x", sinceTag: "v1.2.3", token: "t",
        fetchImpl: async (url) => (String(url).includes("/git/ref/tags/")
          ? { ok: true, status: 200, json: async () => ({ object: { sha: "c".repeat(40) } }) }
          : { ok: false, status: 500, json: async () => ({}) }),
      }),
      /release-notes api:.*500/,
    );
  });

  it("refuses a closed pull request whose merged_at is null (closed unmerged is not a release entry)", async () => {
    const { fetchImpl } = stubFetch([
      { object: { sha } },
      { commit: { committer: { date: "2026-11-25T00:00:00Z" } } },
      [{ number: 4, title: "feat: closed unmerged", state: "closed", merged_at: null }],
      [],
    ]);
    const merged = await fetchMergedPullRequests({ repo: "o/r", sinceTag: "v1.2.3", token: "t", fetchImpl });
    assert.deepEqual(merged, []);
  });

  it("refuses the page-walk cap loudly: nine full pages and a full tenth page is a typed refusal (never a silent truncation), while a short tenth page succeeds", async () => {
    const fullPage = () => Array.from({ length: 100 }, (_, n) => ({ number: n, title: "feat: one more", state: "closed", merged_at: "2026-12-01T00:00:00Z" }));
    const routed = (pages) => {
      let call = 0;
      return async (url) => {
        call += 1;
        const body = pages[Math.min(call - 1, pages.length - 1)];
        return { ok: true, status: 200, json: async () => body };
      };
    };
    const capHit = await fetchMergedPullRequests({
      repo: "o/r", sinceTag: "v1.2.3", token: "t",
      fetchImpl: routed([
        { object: { sha } },
        { commit: { committer: { date: "2026-11-25T00:00:00Z" } } },
        fullPage(), // every pull page is full: the walk reaches the cap
      ]),
    }).then(
      () => ({ refused: false }),
      (error) => ({ refused: true, error }),
    );
    assert.equal(capHit.refused, true, "the cap must refuse, not pass");
    assert.match(capHit.error.message, /release-notes api:.*10 pages/);
    assert.match(capHit.error.message, /remediation=the listing outran the walk cap/, "the designed remediation text survives the factory wiring");
    const shortTenth = await fetchMergedPullRequests({
      repo: "o/r", sinceTag: "v1.2.3", token: "t",
      fetchImpl: routed([
        { object: { sha } },
        { commit: { committer: { date: "2026-11-25T00:00:00Z" } } },
        ...Array.from({ length: 9 }, () => fullPage()),
        [{ number: 3, title: "docs: last page is short", state: "closed", merged_at: "2026-12-02T00:00:00Z" }],
      ]),
    });
    assert.ok(shortTenth.some((entry) => entry.number === 3), "a listing that ends on the tenth page walks to the end without the cap refusal");
  });
});

// The CLI's fetch mode (the release workflow's notes step): the merged pull
// requests come through the API and the block lands in --out. The
// first-release contract is the load-bearing pin: the workflow passes
// --since-tag "" (the previous-release-tag step writes an empty output on
// the first release), and the empty value MUST mean "every merged pull
// request" - zero tag-ref calls, never a tag lookup of "".
describe("the release-notes CLI fetch mode (runCli)", () => {
  // The notes file lives in a temp dir the CALLER removes after its
  // assertions (a finally here would delete it before read() runs).
  const out = async (argv, fetchImpl) => {
    const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "release-notes-fetch-"));
    const notes = join(dir, "notes.md");
    const { runCli } = await import("../scripts/release/release-notes.mjs");
    const result = await runCli([...argv, "--out", notes], { fetchImpl, token: "t", writeFile: (path, content) => fsSync.writeFileSync(path, content) });
    return { result, read: () => readFileSync(notes, "utf8"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  };

  it("coerces an EMPTY --since-tag to the first-release contract: zero tag-ref calls, every merged pull request", async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (String(url).includes("/pulls?")) {
        return { ok: true, status: 200, json: async () => [
          { number: 1, title: "feat: the headline", state: "closed", merged_at: "2026-12-12T00:00:00Z" },
          { number: 2, title: "fix: a rider", state: "closed", merged_at: "2026-12-12T01:00:00Z" },
        ] };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const { result, read, cleanup } = await out(["--repo", "o/r", "--since-tag", "", "--version", "0.1.0", "--date", "2026-12-13"], fetchImpl);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(calls.filter((call) => call.includes("/git/ref/tags/")).length, 0, `the empty value must never reach the API as a tag name; calls: ${calls.join(" | ")}`);
    const block = read();
    assert.match(block, /^## \[0\.1\.0\] - 2026-12-13/);
    assert.match(block, /- the headline \(#1\)/);
    assert.match(block, /- a rider \(#2\)/);
    cleanup();
  });

  it("resolves a real --since-tag through the tag ref and the commit date", async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (String(url).includes("/git/ref/tags/v1.2.3")) return { ok: true, status: 200, json: async () => ({ object: { sha: "b".repeat(40) } }) };
      if (String(url).includes("/commits/")) return { ok: true, status: 200, json: async () => ({ commit: { committer: { date: "2026-12-01T00:00:00Z" } } }) };
      if (String(url).includes("/pulls?")) {
        return { ok: true, status: 200, json: async () => [
          { number: 7, title: "feat: since the tag", state: "closed", merged_at: "2026-12-12T00:00:00Z" },
          { number: 3, title: "docs: before the tag", state: "closed", merged_at: "2026-11-01T00:00:00Z" },
        ] };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const { result, read, cleanup } = await out(["--repo", "o/r", "--since-tag", "v1.2.3", "--version", "1.3.0", "--date", "2026-12-13"], fetchImpl);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(calls.some((call) => call.includes("/git/ref/tags/v1.2.3")), calls.join(" | "));
    const block = read();
    assert.match(block, /- since the tag \(#7\)/);
    assert.ok(!block.includes("#3)"), "pulls merged before the tag commit are excluded");
    cleanup();
  });

  it("refuses an empty token in fetch mode with the typed preflight, before any call", async () => {
    const { runCli } = await import("../scripts/release/release-notes.mjs");
    let called = false;
    const result = await runCli(["--repo", "o/r", "--since-tag", "", "--version", "0.1.0", "--date", "2026-12-13"], { fetchImpl: async () => { called = true; throw new Error("no call"); }, token: "" });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^release-notes token: /);
    assert.match(result.stderr, /remediation=export RELEASE_KIT_TOKEN/);
    assert.equal(called, false, "the preflight must fire before any fetch");
  });

  it("refuses a fetch failure typed, exit 1", async () => {
    const { runCli } = await import("../scripts/release/release-notes.mjs");
    const result = await runCli(["--repo", "o/r", "--since-tag", "", "--version", "0.1.0", "--date", "2026-12-13"], { fetchImpl: async () => { throw new Error("boom"); }, token: "t" });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^release-notes api: /);
  });
});
