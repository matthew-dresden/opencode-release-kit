// Behavior of scripts/release/previous-release-tag.mjs: the resolution of the
// release tag a new release is measured against (the highest release-grammar
// tag strictly below the new one; null when the new release is the first),
// walked through the tags listing with the one shared page-walk and compared
// with the shared strict-semver parser. No network in tests: the fetch
// implementation is an injected seam.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { previousReleaseTagFromNames, resolvePreviousReleaseTag, PreviousReleaseTagError } from "../scripts/release/previous-release-tag.mjs";

describe("previousReleaseTagFromNames (the pure pick over tag names)", () => {
  const pick = (after, names, prefix = "v") => previousReleaseTagFromNames({ afterTag: after, names, tagPrefix: prefix });

  it("picks the highest grammar tag strictly below the new tag", () => {
    assert.equal(pick("v1.3.0", ["v1.2.3", "v1.2.9", "v1.3.0", "v0.9.0"]), "v1.2.9");
    assert.equal(pick("v2.0.0", ["v1.9.9", "v1.10.0"]), "v1.10.0");
    assert.equal(pick("v0.2.0", ["v0.1.0", "v0.1.5"]), "v0.1.5");
  });

  it("compares numerically, not lexically (10 > 9)", () => {
    assert.equal(pick("v1.11.0", ["v1.9.0", "v1.10.0"]), "v1.10.0");
  });

  it("answers null when no tag is below (the first release)", () => {
    assert.equal(pick("v1.3.0", ["v1.3.0", "v2.0.0"]), null);
    assert.equal(pick("v1.3.0", []), null);
    assert.equal(pick("v1.3.0", ["not-a-tag", "other/v1.2.0"]), null);
  });

  it("ignores tags outside the declared prefix", () => {
    assert.equal(pick("v1.3.0", ["ansible/v1.2.0", "v1.2.0"]), "v1.2.0");
  });

  it("ignores grammar-lookalike tags that are not strict semver (suffixes, leading zeros)", () => {
    assert.equal(pick("v1.3.0", ["v1.2.0-rc1", "v01.2.0", "v1.2", "v1.2.0"]), "v1.2.0");
  });

  it("refuses an after-tag outside the release-tag grammar, typed", () => {
    assert.throws(() => pick("1.3.0", []), (error) => {
      assert.ok(error instanceof PreviousReleaseTagError);
      assert.match(error.message, /^previous-release-tag tag-parse: /);
      return true;
    });
    assert.throws(() => pick("v01.3.0", []), /previous-release-tag tag-parse: /);
  });

  it("refuses a bad tag prefix, typed", () => {
    assert.throws(() => pick("v1.3.0", [], ""), /previous-release-tag tag-prefix: /);
  });
});

describe("the previous-release-tag CLI (runCli)", () => {
  it("refuses an empty token with the typed preflight, before any call fires", async () => {
    const { runCli } = await import("../scripts/release/previous-release-tag.mjs");
    let called = false;
    const result = await runCli(["--repo", "o/r", "--after-tag", "v1.3.0", "--tag-prefix", "v"], {
      fetchImpl: async () => { called = true; throw new Error("no call may fire behind the preflight"); },
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^previous-release-tag token: /);
    assert.match(result.stderr, /remediation=export RELEASE_KIT_TOKEN/);
    assert.equal(called, false);
  });

  it("refuses missing arguments with the input component, exit 1", async () => {
    const { runCli } = await import("../scripts/release/previous-release-tag.mjs");
    const result = await runCli(["--repo", "o/r"], { fetchImpl: async () => { throw new Error("no call"); } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^previous-release-tag input: /);
  });
});

describe("resolvePreviousReleaseTag (the tags listing through an injected fetch)", () => {
  const tagsPage = (names) => async (url) => ({
    ok: true,
    status: 200,
    json: async () => names.map((name) => ({ name, commit: { sha: "a".repeat(40) } })),
  });

  it("resolves the previous tag from one page", async () => {
    const tag = await resolvePreviousReleaseTag({
      repo: "o/r",
      afterTag: "v1.3.0",
      tagPrefix: "v",
      token: "t",
      fetchImpl: tagsPage(["v1.2.3", "v1.1.0"]),
    });
    assert.equal(tag, "v1.2.3");
  });

  it("answers null (exit 0 contract upstream) when the listing holds no lower tag", async () => {
    const tag = await resolvePreviousReleaseTag({ repo: "o/r", afterTag: "v1.3.0", tagPrefix: "v", token: "t", fetchImpl: tagsPage([]) });
    assert.equal(tag, null);
  });

  it("walks pagination until the short page", async () => {
    const seen = [];
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ name: `v9.0.${i}`, commit: { sha: "a".repeat(40) } }));
    const fetchImpl = async (url) => {
      seen.push(String(url));
      const page = String(url).includes("page=2") ? ["v1.2.0", "v1.1.0"] : fullPage;
      return { ok: true, status: 200, json: async () => page.map((name) => (typeof name === "string" ? { name, commit: { sha: "a".repeat(40) } } : name)) };
    };
    const tag = await resolvePreviousReleaseTag({ repo: "o/r", afterTag: "v1.3.0", tagPrefix: "v", token: "t", fetchImpl });
    assert.equal(tag, "v1.2.0");
    assert.equal(seen.length, 2, seen.join("\n"));
    assert.ok(seen[1].includes("page=2"), seen.join("\n"));
  });

  it("refuses an api failure, typed", async () => {
    await assert.rejects(
      () => resolvePreviousReleaseTag({ repo: "o/r", afterTag: "v1.3.0", tagPrefix: "v", token: "t", fetchImpl: async () => { throw new Error("boom"); } }),
      /previous-release-tag api: /,
    );
  });

  it("refuses a non-ok listing, typed, naming the status", async () => {
    const fetchImpl = async () => ({ ok: false, status: 403, json: async () => ({ message: "rate limited" }) });
    await assert.rejects(
      () => resolvePreviousReleaseTag({ repo: "o/r", afterTag: "v1.3.0", tagPrefix: "v", token: "t", fetchImpl }),
      /previous-release-tag api:.*403/,
    );
  });
});
