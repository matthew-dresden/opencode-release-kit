// Behavior of scripts/release/release-notes.mjs: the pure grouping core (PR
// entries -> the house changelog block: one "## [<version>] - <date>" with
// the fixed section order Breaking Changes, Added, Fixed, Maintenance, each
// section only when non-empty, bullets "- <title> (#<number>)"), the
// changelog prepend, and the GitHub loader that lists merged pull requests
// since a tag through an injected fetch (no test reaches the network).
import assert from "node:assert/strict";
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
