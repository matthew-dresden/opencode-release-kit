// Behavior of actions/verdict-gate/verdict-gate.mjs: the dual-gate merge
// discipline as a machine check. Green CI alone is never enough: a registered
// verdict marker comment on the pull request, authored by the one declared
// writer, must attest the pull request's CURRENT head sha, and every required
// check of that head must have concluded success. Every violation is a typed
// one-liner "verdict-gate <component>: <problem>; remediation=<remediation>"
// and fails the run. The GitHub API comes in through an injected fetch; no
// test reaches the network.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { VerdictGateError, checkRequiredChecks, findVerdictMarker, parseRequiredChecks, runVerdictGate } from "../actions/verdict-gate/verdict-gate.mjs";

const shaHead = "a".repeat(40);
const shaOld = "b".repeat(40);
const WRITER = "release-judges[bot]";
const MARKER = "VERDICT-PANEL: APPROVED";

// pull(number) - the GET /pulls answer for an open PR at shaHead.
const pull = (number, over = {}) => ({ number, state: "open", merged_at: null, head: { sha: shaHead }, ...over });

// comments(pages) - the GET /issues/<n>/comments answers, one page per
// entry; each entry is a page: an array of bodies, each authored by WRITER
// unless the body is prefixed with "as someone-else|".
const comments = (pages) =>
  pages.map((page) =>
    page.map((body) => ({
      user: { login: body.startsWith("as someone-else|") ? "someone-else" : WRITER },
      body: body.replace("as someone-else|", ""),
    })),
  );

// checksPage(...runs) - the GET /commits/<sha>/check-runs answer; each run is
// [name, conclusion] with conclusion null meaning still in progress.
const checksPage = (...runs) => ({
  total_count: runs.length,
  check_runs: runs.map(([name, conclusion]) => ({ name, status: conclusion === null ? "in_progress" : "completed", conclusion })),
});

// apiRoute - a routing stub fetch: keyed by the call sequence, one JSON body
// per call.
const apiRoute = (bodies) => {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push({ url: String(url), method: options?.method ?? "GET", headers: options?.headers });
    const body = bodies[seen.length - 1];
    if (body === undefined) throw new Error(`unexpected call ${seen.length}: ${url}`);
    return { ok: true, status: 200, json: async () => body, headers: new Map() };
  };
  return { seen, fetchImpl };
};

const pass = async (over = {}) => {
  const { seen, fetchImpl } = apiRoute([
    pull(7, over.pull),
    ...comments(over.comments ?? [[`${MARKER}\n\nhead ${shaHead}`]]),
    checksPage(...(over.checks ?? [["test", "success"], ["lint", "success"]])),
  ]);
  const result = await runVerdictGate({
    repo: "matthew-dresden/opencode-release-kit",
    pr: 7,
    marker: MARKER,
    writer: WRITER,
    requiredChecks: ["test", "lint"],
    token: "token-123",
    fetchImpl,
  });
  return { result, seen };
};

const refusal = async (over = {}) => {
  let caught;
  try {
    const { seen, fetchImpl } = apiRoute([
      pull(7, over.pull),
      ...comments(over.comments ?? [[`${MARKER}\n\nhead ${shaHead}`]]),
      checksPage(...(over.checks ?? [["test", "success"], ["lint", "success"]])),
    ]);    await runVerdictGate({
      repo: "matthew-dresden/opencode-release-kit",
      pr: 7,
      marker: MARKER,
      writer: WRITER,
      requiredChecks: over.requiredChecks ?? ["test", "lint"],
      token: "token-123",
      fetchImpl,
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof VerdictGateError, `a typed VerdictGateError, got ${caught}`);
  assert.match(caught.message, /^verdict-gate /);
  assert.match(caught.message, /; remediation=/);
  return caught;
};

describe("the green path: marker by the declared writer attesting the current head, all required checks success", () => {
  it("passes and reports the attested head and the verified checks", async () => {
    const { result, seen } = await pass();
    assert.equal(result.head, shaHead);
    assert.equal(result.attestedSha, shaHead);
    assert.deepEqual(result.verifiedChecks, ["test", "lint"]);
    assert.equal(seen[0].url.includes("/pulls/7"), true, seen[0].url);
    assert.equal(seen[0].headers.Authorization, "Bearer token-123");
    assert.equal(seen[1].url.includes("/issues/7/comments"), true, seen[1].url);
    assert.equal(seen[2].url.includes(`/commits/${shaHead}/check-runs`), true, seen[2].url);
  });

  it("finds the latest marker comment when several carry the marker (the newest attestation wins)", async () => {
    const { result } = await pass({ comments: [[`${MARKER}\n\nhead ${shaOld}`, `${MARKER}\n\nhead ${shaHead}`]] });
    assert.equal(result.attestedSha, shaHead);
  });

  it("follows pagination: a marker on the second comment page is found (a short page ends the walk)", async () => {
    const filler = Array.from({ length: 100 }, (_, index) => ({ user: { login: "reviewer" }, body: `comment ${index}` }));
    const bodies = [pull(7), filler, [{ user: { login: WRITER }, body: `${MARKER}\nhead ${shaHead}` }], checksPage(["test", "success"], ["lint", "success"])];
    const fetchImpl = async () => {
      const body = bodies.shift();
      return { ok: true, status: 200, json: async () => body, headers: new Map() };
    };
    const result = await runVerdictGate({
      repo: "o/r", pr: 7, marker: MARKER, writer: WRITER, requiredChecks: ["test", "lint"], token: "t", fetchImpl,
    });
    assert.equal(result.attestedSha, shaHead);
  });

  it("refuses the walk cap loudly: a comment listing that never ends within ten full pages is a typed refusal, never a silent truncation", async () => {
    const fullCommentPage = Array.from({ length: 100 }, (_, index) => ({ user: { login: "reviewer" }, body: `comment ${index}` }));
    const sha = "d".repeat(40);
    const fetchImpl = async (url) => {
      const path = String(url);
      if (path.includes("/pulls/")) return { ok: true, status: 200, json: async () => ({ state: "open", merged_at: null, head: { sha } }) };
      return { ok: true, status: 200, json: async () => fullCommentPage };
    };
    await assert.rejects(
      () => runVerdictGate({ repo: "o/r", pr: 7, marker: MARKER, writer: WRITER, requiredChecks: ["test"], token: "t", fetchImpl }),
      (error) => {
        assert.match(error.message, /verdict-gate api:.*10 pages/);
        assert.match(error.message, /; input=/, "the house format carries the safe input segment");
        assert.match(error.message, /remediation=the listing outran/, "the designed remediation text survives the factory wiring");
        return true;
      },
    );
  });

  it("accepts the marker when the head sha appears anywhere in the comment body (prose around it is fine)", async () => {
    const { result } = await pass({ comments: [[`${MARKER}\n\nPanel verdict for head ${shaHead} (round 2): approved.`]] });
    assert.equal(result.attestedSha, shaHead);
  });
});

describe("the typed refusal matrix", () => {
  it("refuses a closed pull request", async () => {
    const caught = await refusal({ pull: { state: "closed", merged_at: "2026-12-01T00:00:00Z" } });
    assert.match(caught.message, /verdict-gate pr-state/);
  });

  it("refuses a merged pull request", async () => {
    const caught = await refusal({ pull: { state: "closed", merged_at: "2026-12-01T00:00:00Z", merged: true } });
    assert.match(caught.message, /verdict-gate pr-state/);
  });

  it("refuses when no comment carries the marker", async () => {
    const caught = await refusal({ comments: [[`unrelated review comment`], [`another page`]] });
    assert.match(caught.message, /verdict-gate no-verdict-marker/);
  });

  it("refuses when only an undeclared writer posted the marker (a marker from any other login is not a verdict)", async () => {
    const caught = await refusal({ comments: [[`as someone-else|${MARKER}\n\nhead ${shaHead}`]] });
    assert.match(caught.message, /verdict-gate no-verdict-marker/);
    assert.match(caught.message, /someone-else/, "the message names the undeclared writers seen");
    assert.doesNotMatch(caught.message, new RegExp(shaHead), "no attestation leaked into the refusal");
  });

  it("refuses a marker that attests an older head (the marker must ride the current head)", async () => {
    const caught = await refusal({ comments: [[`${MARKER}\n\nhead ${shaOld}`]] });
    assert.match(caught.message, /verdict-gate marker-head-mismatch/);
    assert.ok(caught.message.includes(shaOld.slice(0, 12)) && caught.message.includes(shaHead.slice(0, 12)), caught.message);
  });

  it("refuses a marker comment that names no head sha at all", async () => {
    const caught = await refusal({ comments: [[`${MARKER}\n\napproved, but no head recorded`]] });
    assert.match(caught.message, /verdict-gate marker-head-mismatch/);
  });

  it("refuses the FIRST missing required check in input order", async () => {
    const caught = await refusal({ checks: [["lint", "success"], ["other", "success"]] });
    assert.match(caught.message, /verdict-gate check-missing: required check "test"/);
  });

  it("refuses a pending required check and a failed required check", async () => {
    const caught = await refusal({ checks: [["test", "success"], ["lint", null]] });
    assert.match(caught.message, /verdict-gate check-pending: required check "lint" is still in_progress/);
    const failed = await refusal({ checks: [["test", "success"], ["lint", "failure"]] });
    assert.match(failed.message, /verdict-gate check-failed: required check "lint" concluded failure/);
  });

  it("refuses when the required-check list is empty after parsing", () => {
    typedEmpty(() => parseRequiredChecks(""));
    typedEmpty(() => parseRequiredChecks("   "));
    typedEmpty(() => parseRequiredChecks(",, ,"));
    function typedEmpty(fn) {
      assert.throws(fn, (error) => {
        assert.match(error.message, /^verdict-gate required-checks: /);
        return true;
      });
    }
  });
});

describe("parsing and the pure helpers", () => {
  it("parses the required-check list as comma or newline separated, trimmed, deduplicated in order", () => {
    assert.deepEqual(parseRequiredChecks("test, lint\nci  ,\ntest"), ["test", "lint", "ci"]);
  });

  it("finds the writer's latest marker comment and ignores undeclared writers", () => {
    const page = [
      { user: { login: WRITER }, body: `${MARKER}\nhead ${shaOld}` },
      { user: { login: "someone-else" }, body: `${MARKER}\nhead ${shaHead}` },
      { user: { login: WRITER }, body: `${MARKER}\nhead ${shaHead}` },
    ];
    const marker = findVerdictMarker(page, MARKER, WRITER);
    assert.ok(marker.body.includes(shaHead));
    assert.equal(marker.isFromWriter, true);
  });

  it("verifies the required checks against the check-runs page and reports the first problem in input order", () => {
    const page = checksPage(["lint", "success"], ["test", "success"], ["docs", "failure"]);
    assert.deepEqual(checkRequiredChecks(["test", "lint"], page.check_runs), ["test", "lint"]);
    assert.throws(() => checkRequiredChecks(["test", "nope"], page.check_runs), /check-missing: required check "nope"/);
    assert.throws(() => checkRequiredChecks(["docs", "test"], page.check_runs), /check-failed: required check "docs" concluded failure/, "input order wins");
  });
});
