// Behavior of scripts/release/tag-release.mjs: the immutable-tag rule (a tag
// is created once; an existing tag at the SAME commit sha is an idempotent
// no-op; moving an existing tag to another sha is a typed refusal), the
// strict-semver tag shape, and the GitHub ref executor through an injected
// fetch. No test reaches the network or git.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TAG_PREFIX_PATTERN, planTag, tagExists } from "../scripts/release/tag-release.mjs";

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);

describe("tagExists / planTag (the immutable-tag rule)", () => {
  it("plans a create when the ref does not exist", () => {
    assert.deepEqual(tagExists(undefined, "v1.2.3"), false);
    assert.deepEqual(planTag({ tag: "v1.2.3", sha: shaA, existingRefSha: null }), { action: "create", tag: "v1.2.3", sha: shaA });
  });

  it("plans a noop when the tag already points at the same sha (idempotent re-run)", () => {
    assert.deepEqual(tagExists(shaA, "v1.2.3"), true);
    assert.deepEqual(planTag({ tag: "v1.2.3", sha: shaA, existingRefSha: shaA }), { action: "noop", tag: "v1.2.3", sha: shaA });
  });

  it("refuses to move an existing tag to another sha, typed", () => {
    assert.throws(
      () => planTag({ tag: "v1.2.3", sha: shaB, existingRefSha: shaA }),
      (error) => {
        assert.match(error.message, /^tag-release tag-immutable: /);
        assert.ok(error.message.includes("v1.2.3"), error.message);
        assert.ok(error.message.includes(shaA.slice(0, 12)), error.message);
        assert.ok(error.message.includes(shaB.slice(0, 12)), error.message);
        assert.ok(/remediation=/.test(error.message));
        return true;
      },
    );
  });

  it("refuses a non-strict-semver tag and a bad sha, typed", () => {
    for (const tag of ["1.2.3", "v01.2.3", "v1.2", "v1.2.3-rc1", "release-1.2.3"]) {
      assert.throws(() => planTag({ tag, sha: shaA, existingRefSha: null }), (error) => {
        assert.match(error.message, /^tag-release tag-parse: /);
        assert.ok(error.message.includes(`input=${tag}`));
        return true;
      }, tag);
    }
    assert.throws(() => planTag({ tag: "v1.2.3", sha: "nothex", existingRefSha: null }), /tag-release sha/);
    assert.throws(() => planTag({ tag: "v1.2.3", sha: "a".repeat(39), existingRefSha: null }), /tag-release sha/);
  });

  it("accepts the scoped prefixes the house convention declares (every prefix ends in v)", () => {
    assert.deepEqual(planTag({ tag: "release/v1.2.3", sha: shaA, existingRefSha: null }).action, "create");
    assert.deepEqual(planTag({ tag: "ansible/v0.1.0", sha: shaA, existingRefSha: null }).action, "create");
  });

  it("exports the strict tag pattern with a required prefix", () => {
    assert.equal(TAG_PREFIX_PATTERN.test("v1.2.3"), true);
    assert.equal(TAG_PREFIX_PATTERN.test("1.2.3"), false);
    assert.equal(TAG_PREFIX_PATTERN.test("v1.2.3-rc1"), false);
    assert.equal(TAG_PREFIX_PATTERN.test("v01.2.3"), false);
  });
});

describe("createTagRef (the GitHub ref executor through an injected fetch)", () => {
  const pull = (body) => async (url, options) => ({ ok: true, status: 200, json: async () => body, headers: new Map(), url: String(url), method: options.method });

  it("creates the ref when it does not exist and asserts the payload", async () => {
    const { createTagRef } = await import("../scripts/release/tag-release.mjs");
    const seen = [];
    const api = async (url, options) => {
      seen.push({ url: String(url), method: options.method, body: options.body === undefined ? undefined : JSON.parse(options.body), headers: options.headers });
      if (seen.length === 1) return { ok: false, status: 404, json: async () => ({ message: "Not Found" }) };
      return { ok: true, status: 201, json: async () => ({ ref: "refs/tags/v1.3.0" }) };
    };
    const result = await createTagRef({ repo: "matthew-dresden/opencode-release-kit", tag: "v1.3.0", sha: shaA, token: "token-123", fetchImpl: api });
    assert.deepEqual(result, { action: "create", tag: "v1.3.0", sha: shaA });
    assert.equal(seen[0].url.includes("/git/ref/tags/v1.3.0"), true, seen[0].url);
    assert.equal(seen[0].headers.Authorization, "Bearer token-123");
    assert.equal(seen[1].url.includes("/git/refs"), true, seen[1].url);
    assert.deepEqual(seen[1].body, { ref: "refs/tags/v1.3.0", sha: shaA });
  });

  it("is a noop when the existing ref already points at the wanted sha", async () => {
    const { createTagRef } = await import("../scripts/release/tag-release.mjs");
    const seen = [];
    const result = await createTagRef({
      repo: "o/r", tag: "v1.3.0", sha: shaA, token: "t",
      fetchImpl: async (url, options) => {
        seen.push(options.method);
        return pull({ object: { sha: shaA } })(url, options);
      },
    });
    assert.deepEqual(result, { action: "noop", tag: "v1.3.0", sha: shaA });
    assert.deepEqual(seen, ["GET"], "no create call may fire behind the noop");
  });

  it("refuses the move when the existing ref points elsewhere, typed, and creates nothing", async () => {
    const { createTagRef } = await import("../scripts/release/tag-release.mjs");
    const methods = [];
    await assert.rejects(
      () => createTagRef({
        repo: "o/r", tag: "v1.3.0", sha: shaB, token: "t",
        fetchImpl: async (url, options) => {
          methods.push(options.method);
          return pull({ object: { sha: shaA } })(url, options);
        },
      }),
      /tag-release tag-immutable/,
    );
    assert.deepEqual(methods, ["GET"], "the refusal must fire before any create call");
  });

  it("refuses an api failure on the read or the write, typed", async () => {
    const { createTagRef } = await import("../scripts/release/tag-release.mjs");
    await assert.rejects(
      () => createTagRef({ repo: "o/r", tag: "v1.3.0", sha: shaA, token: "t", fetchImpl: async () => { throw new Error("boom"); } }),
      /tag-release api/,
    );
    await assert.rejects(
      () => createTagRef({
        repo: "o/r", tag: "v1.3.0", sha: shaA, token: "t",
        fetchImpl: async (url) => (String(url).includes("/git/ref/tags/")
          ? { ok: false, status: 404, json: async () => ({ message: "Not Found" }) }
          : { ok: false, status: 422, json: async () => ({ message: "Validation Failed" }) }),
      }),
      /tag-release api:.*422/,
    );
  });
});
