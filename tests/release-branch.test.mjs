// Behavior of scripts/release/release-branch.mjs: the API-only release-branch
// publisher (the git-facing equivalent of the sibling repos'
// publish_release_branch machinery, rebuilt on the REST API): a branch is
// created once at the base commit or fast-forwarded by construction (the new
// commit's parents name the current tip), never force-moved; a tip that
// already carries exactly the given contents is the read-only noop of an
// idempotent re-run; an absent branch whose files equal the base's contents
// is the typed nothing-to-release refusal; a lost update race is refused
// typed after re-reading the ref. Every GitHub call rides an injected fetch -
// no test reaches the network or git.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { publishReleaseBranch, ReleaseBranchError } from "../scripts/release/release-branch.mjs";

const shaBase = "a".repeat(40);
const shaTip = "b".repeat(40);
const shaNew = "c".repeat(40);
const shaNewer = "d".repeat(40);
const treeOld = "1".repeat(40);

// A scripted fake of the GitHub REST surface: answers from a queue of
// answers per method+path pattern and records every call. `fetchImpl` is the
// injected seam.
function fakeApi(routes, { record = [] } = {}) {
  const fetchImpl = async (url, options = {}) => {
    const method = options.method ?? "GET";
    const path = String(url).replace(/^https:\/\/api\.github\.com\/repos\/o\/r/, "").replace(/\?ref=[0-9a-f]+$/, "");
    record.push({ path, method, body: options.body === undefined ? undefined : JSON.parse(options.body) });
    const match = routes.find(([routeMethod, pattern]) => routeMethod === method && new RegExp(pattern).test(path));
    if (match === undefined) throw new Error(`fakeApi: no route for ${method} ${path}`);
    const answer = match[2];
    return typeof answer === "function" ? answer(record) : answer();
  };
  return { fetchImpl, record };
}

const ok = (body) => async () => ({ ok: true, status: 200, json: async () => body });
const notFound = () => ({ ok: false, status: 404, json: async () => ({ message: "Not Found" }) });
const contents = (text) => async () => ({ ok: true, status: 200, json: async () => ({ content: Buffer.from(text, "utf8").toString("base64"), encoding: "base64" }) });

const FILES = [
  { path: "package.json", content: '{\n  "version": "1.3.0"\n}\n' },
  { path: "CHANGELOG.md", content: "# Changelog\n\n## [1.3.0] - 2026-12-13\n" },
];
const OTHER = (path) => FILES.find((file) => file.path === path).content.replace("1.3.0", "1.2.3");

describe("publishReleaseBranch (the API branch publisher through an injected fetch)", () => {
  it("creates the branch when the ref does not exist and asserts the payload chain", async () => {
    const { fetchImpl, record } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, notFound],
      ["GET", `/contents/package\\.json`, notFound],
      ["GET", `/contents/CHANGELOG\\.md`, notFound],
      ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeOld })],
      ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
      ["POST", `/git/trees$`, ok({ sha: "8".repeat(40) })],
      ["POST", `/git/commits$`, ok({ sha: shaNew })],
      ["POST", `/git/refs$`, ok({ ref: "refs/heads/release/v1.3.0" })],
    ]);
    const result = await publishReleaseBranch({
      repo: "o/r",
      branch: "release/v1.3.0",
      baseSha: shaBase,
      message: "chore(release): v1.3.0",
      files: FILES,
      token: "t",
      fetchImpl,
    });
    assert.deepEqual(result, { action: "created", branch: "release/v1.3.0", commitSha: shaNew });
    const paths = record.map((entry) => entry.path);
    assert.equal(paths.filter((path) => path === "/git/blobs").length, 2, "one blob per file");
    const tree = record.find((entry) => entry.path === "/git/trees");
    assert.deepEqual(tree.body.base_tree, treeOld, "the create path bases the tree on the base commit");
    const commit = record.filter((entry) => entry.path === "/git/commits").pop();
    assert.deepEqual(commit.body.parents, [shaBase], "one parent: the base commit");
    const ref = record.find((entry) => entry.path === "/git/refs");
    assert.deepEqual(ref.body, { ref: "refs/heads/release/v1.3.0", sha: shaNew });
    assert.equal(record.filter((entry) => entry.method === "PATCH").length, 0, "a create never PATCHes an existing ref");
  });

  it("fast-forwards the branch when it exists, with the tip and the base as parents", async () => {
    let tip = shaTip;
    const { fetchImpl, record } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, () => ok({ object: { sha: tip } })()],
      ["GET", `/contents/package\\.json`, contents(OTHER("package.json"))],
      ["GET", `/contents/CHANGELOG\\.md`, contents(OTHER("CHANGELOG.md"))],
      ["GET", `/git/commits/${shaTip}$`, ok({ tree_sha: treeOld })],
      ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
      ["POST", `/git/trees$`, ok({ sha: "8".repeat(40) })],
      ["POST", `/git/commits$`, ok({ sha: shaNew })],
      ["PATCH", `/git/refs/heads/release/v1\\.3\\.0$`, () => {
        tip = shaNew;
        return ok({ object: { sha: shaNew } })();
      }],
    ]);
    const result = await publishReleaseBranch({
      repo: "o/r",
      branch: "release/v1.3.0",
      baseSha: shaBase,
      message: "chore(release): v1.3.0",
      files: FILES,
      token: "t",
      fetchImpl,
    });
    assert.deepEqual(result, { action: "updated", branch: "release/v1.3.0", commitSha: shaNew });
    const commit = record.filter((entry) => entry.path === "/git/commits").pop();
    assert.deepEqual(commit.body.parents, [shaTip, shaBase], "the update merges the base in (no force, FF by construction)");
    const patch = record.find((entry) => entry.method === "PATCH");
    assert.ok(patch, "the update PATCHes the branch ref");
    assert.equal(patch.body.force, false, "never a force update");
    assert.equal(record.filter((entry) => entry.path === "/git/ref/heads/release/v1.3.0").length, 2, "the ref is re-read after the patch (the lost-race check)");
  });

  it("dedupes the parents when the tip already is the base", async () => {
    let tip = shaBase;
    const { fetchImpl, record } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, () => ok({ object: { sha: tip } })()],
      ["GET", `/contents/package\\.json`, contents(OTHER("package.json"))],
      ["GET", `/contents/CHANGELOG\\.md`, contents(OTHER("CHANGELOG.md"))],
      ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeOld })],
      ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
      ["POST", `/git/trees$`, ok({ sha: "8".repeat(40) })],
      ["POST", `/git/commits$`, ok({ sha: shaNew })],
      ["PATCH", `/git/refs/heads/release/v1\\.3\\.0$`, () => {
        tip = shaNew;
        return ok({ object: { sha: shaNew } })();
      }],
    ]);
    await publishReleaseBranch({
      repo: "o/r",
      branch: "release/v1.3.0",
      baseSha: shaBase,
      message: "m",
      files: FILES,
      token: "t",
      fetchImpl,
    });
    const commit = record.filter((entry) => entry.path === "/git/commits").pop();
    assert.deepEqual(commit.body.parents, [shaBase], "no duplicate parent");
  });

  it("is a read-only noop when the tip already carries exactly the given contents (idempotent re-run)", async () => {
    const { fetchImpl, record } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, ok({ object: { sha: shaTip } })],
      ["GET", `/contents/package\\.json`, contents(FILES[0].content)],
      ["GET", `/contents/CHANGELOG\\.md`, contents(FILES[1].content)],
    ]);
    const result = await publishReleaseBranch({
      repo: "o/r",
      branch: "release/v1.3.0",
      baseSha: shaBase,
      message: "m",
      files: FILES,
      token: "t",
      fetchImpl,
    });
    assert.deepEqual(result, { action: "noop", branch: "release/v1.3.0", commitSha: shaTip });
    assert.equal(record.filter((entry) => entry.method === "PATCH").length, 0, "a noop never writes");
    assert.equal(record.filter((entry) => entry.method === "POST").length, 0, "a noop creates no blobs, trees or commits");
    assert.ok(!record.some((entry) => entry.path === "/git/commits"), "a noop never re-reads the tip commit");
  });

  it("refuses nothing-to-release when the branch is absent and the files equal the base's contents, typed", async () => {
    const { fetchImpl, record } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, notFound],
      ["GET", `/contents/package\\.json`, contents(FILES[0].content)],
      ["GET", `/contents/CHANGELOG\\.md`, contents(FILES[1].content)],
    ]);
    await assert.rejects(
      () =>
        publishReleaseBranch({
          repo: "o/r",
          branch: "release/v1.3.0",
          baseSha: shaBase,
          message: "m",
          files: FILES,
          token: "t",
          fetchImpl,
        }),
      (error) => {
        assert.ok(error instanceof ReleaseBranchError);
        assert.match(error.message, /^release-branch nothing-to-release: /);
        return true;
      },
    );
    assert.equal(record.filter((entry) => entry.method === "POST").length, 0);
  });

  it("detects a one-file difference against the tip (a partial re-run still updates)", async () => {
    let tip = shaTip;
    const { fetchImpl } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, () => ok({ object: { sha: tip } })()],
      ["GET", `/contents/package\\.json`, contents(FILES[0].content)],
      ["GET", `/contents/CHANGELOG\\.md`, contents(OTHER("CHANGELOG.md"))],
      ["GET", `/git/commits/${shaTip}$`, ok({ tree_sha: treeOld })],
      ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
      ["POST", `/git/trees$`, ok({ sha: "8".repeat(40) })],
      ["POST", `/git/commits$`, ok({ sha: shaNew })],
      ["PATCH", `/git/refs/heads/release/v1\\.3\\.0$`, () => {
        tip = shaNew;
        return ok({ object: { sha: shaNew } })();
      }],
    ]);
    const result = await publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "m", files: FILES, token: "t", fetchImpl });
    assert.equal(result.action, "updated");
  });

  it("refuses a lost update race after the patch (the ref no longer points at the new commit), typed", async () => {
    let reads = 0;
    const { fetchImpl } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, () => {
        reads += 1;
        return ok({ object: { sha: reads === 1 ? shaTip : shaNewer } })();
      }],
      ["GET", `/contents/package\\.json`, contents(OTHER("package.json"))],
      ["GET", `/contents/CHANGELOG\\.md`, contents(OTHER("CHANGELOG.md"))],
      ["GET", `/git/commits/${shaTip}$`, ok({ tree_sha: treeOld })],
      ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
      ["POST", `/git/trees$`, ok({ sha: "8".repeat(40) })],
      ["POST", `/git/commits$`, ok({ sha: shaNew })],
      ["PATCH", `/git/refs/heads/release/v1\\.3\\.0$`, ok({ object: { sha: shaNew } })],
    ]);
    await assert.rejects(
      () =>
        publishReleaseBranch({
          repo: "o/r",
          branch: "release/v1.3.0",
          baseSha: shaBase,
          message: "m",
          files: FILES,
          token: "t",
          fetchImpl,
        }),
      /release-branch race: /,
    );
    assert.equal(reads, 2, "one read before the patch, one after");
  });

  it("refuses an api failure anywhere in the chain, typed", async () => {
    const failing = async () => {
      throw new Error("boom");
    };
    await assert.rejects(
      () => publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "m", files: FILES, token: "t", fetchImpl: failing }),
      /release-branch api: /,
    );
  });

  it("refuses an api failure status, typed, naming the status", async () => {
    const { fetchImpl } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, async () => ({ ok: false, status: 500, json: async () => ({ message: "Server Error" }) })],
    ]);
    await assert.rejects(
      () => publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "m", files: FILES, token: "t", fetchImpl }),
      /release-branch api:.*500/,
    );
  });

  it("refuses a bad branch name, typed", async () => {
    for (const branch of ["", "release/ v1", "-release/v1", "release/v1\nx"]) {
      await assert.rejects(
        () => publishReleaseBranch({ repo: "o/r", branch, baseSha: shaBase, message: "m", files: FILES, token: "t", fetchImpl: async () => { throw new Error("no call"); } }),
        /release-branch branch: /,
        branch,
      );
    }
  });

  it("refuses an empty file list, typed (a release with no content is a caller bug)", async () => {
    await assert.rejects(
      () => publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "m", files: [], token: "t", fetchImpl: async () => { throw new Error("no call"); } }),
      /release-branch files: /,
    );
  });

  it("refuses a base sha that is not a full 40-hex commit sha, typed", async () => {
    await assert.rejects(
      () => publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: "abc123", message: "m", files: FILES, token: "t", fetchImpl: async () => { throw new Error("no call"); } }),
      /release-branch api: /,
    );
  });
});
