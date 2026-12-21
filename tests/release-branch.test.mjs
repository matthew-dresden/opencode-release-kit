// Behavior of scripts/release/release-branch.mjs: the API-only release-branch
// publisher (the git-facing equivalent of the sibling repos'
// publish_release_branch machinery, rebuilt on the REST API): a branch is
// created once at the base commit or fast-forwarded by construction (the new
// commit names the current tip as a parent), never force-moved; a tip is the
// noop of an idempotent re-run ONLY when its tree is the tree this run builds
// for the current base (content decides, never ancestry); an absent branch
// whose files equal the base's contents is the typed nothing-to-release
// refusal; a lost update race is refused typed after re-reading the ref.
// Every commit written carries the BASE tip's tree plus the release files,
// so the release pull request's diff (and its squash merge) is exactly the
// release files whatever the existing tip was - the property the tree-level
// suite below proves through a stateful fake of the git-data surface, then
// cross-checks on every refreshed or created row through real git on a
// scratch repository. Every GitHub call rides an injected fetch; no test
// reaches the network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { devNull } from "node:os";
import { after, describe, it } from "node:test";

import { publishReleaseBranch, ReleaseBranchError } from "../scripts/release/release-branch.mjs";
import { cleanupScratch, makeTempDir } from "./helpers/fixtures.mjs";

after(cleanupScratch);

const shaBase = "a".repeat(40);
const shaTip = "b".repeat(40);
const shaNew = "c".repeat(40);
const shaNewer = "d".repeat(40);
const treeOld = "1".repeat(40);
const treeBase = "2".repeat(40);
const treeNew = "8".repeat(40);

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

describe("publishReleaseBranch (the API branch publisher through an injected fetch)", () => {
  it("creates the branch when the ref does not exist and asserts the payload chain", async () => {
    const { fetchImpl, record } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, notFound],
      ["GET", `/contents/package\\.json`, notFound],
      ["GET", `/contents/CHANGELOG\\.md`, notFound],
      ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeOld })],
      ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
      ["POST", `/git/trees$`, ok({ sha: treeNew })],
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
      ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeBase })],
      ["GET", `/git/commits/${shaTip}$`, ok({ tree_sha: treeOld })],
      ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
      ["POST", `/git/trees$`, ok({ sha: treeNew })],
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
    const tree = record.find((entry) => entry.path === "/git/trees");
    assert.equal(tree.body.base_tree, treeBase, "the refreshed tree grows from the BASE commit's tree");
    assert.notEqual(tree.body.base_tree, treeOld, "never from the stale release tip's tree: the tip's tree sha is read only to compare (it differs here, so the tip is refreshed)");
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
      ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeOld })],
      ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
      ["POST", `/git/trees$`, ok({ sha: treeNew })],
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
    assert.equal(record.find((entry) => entry.path === "/git/trees").body.base_tree, treeOld, "the tree grows from the base commit's tree here too");
  });

  it("refuses, typed, a tip commit whose answer carries no tree sha (the noop cannot be decided)", async () => {
    const { fetchImpl } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, ok({ object: { sha: shaTip } })],
      ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeBase })],
      ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
      ["POST", `/git/trees$`, ok({ sha: treeNew })],
      ["GET", `/git/commits/${shaTip}$`, ok({ parents: [{ sha: shaBase }] })],
    ]);
    await assert.rejects(
      () => publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "m", files: FILES, token: "t", fetchImpl }),
      (error) => {
        assert.ok(error instanceof ReleaseBranchError);
        assert.match(error.message, /^release-branch api: the commit carries no tree sha; input=b{40}; /);
        return true;
      },
    );
  });

  // A create must answer a 40-hex sha. Both a missing and a malformed one
  // are the typed refusal, and both refusals echo the failing API PATH as
  // their input, never a field of the answer (the github-api.mjs contract:
  // a response field is neither known safe nor bounded).
  for (const [shape, answer] of [["missing", {}], ["malformed", { sha: "abc" }]]) {
    it(`refuses, typed, a tree create with a ${shape} sha (nothing is compared against it, no commit is posted)`, async () => {
      const { fetchImpl, record } = fakeApi([
        ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, ok({ object: { sha: shaTip } })],
        ["GET", `/git/commits/${shaTip}$`, ok({ tree_sha: treeOld })],
        ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeBase })],
        ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
        ["POST", `/git/trees$`, ok(answer)],
      ]);
      await assert.rejects(
        () => publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "m", files: FILES, token: "t", fetchImpl }),
        (error) => {
          assert.ok(error instanceof ReleaseBranchError);
          assert.match(error.message, /^release-branch api: the created tree carries no usable sha; input=\/git\/trees; /);
          return true;
        },
      );
      assert.ok(record.filter((entry) => entry.method === "POST" && entry.path === "/git/commits").length === 0, "no commit may be posted on a tree with no usable sha");
    });

    it(`refuses, typed, a commit create with a ${shape} sha (the branch ref is never written)`, async () => {
      const { fetchImpl, record } = fakeApi([
        ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, notFound],
        ["GET", `/contents/package\\.json`, notFound],
        ["GET", `/contents/CHANGELOG\\.md`, notFound],
        ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeOld })],
        ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
        ["POST", `/git/trees$`, ok({ sha: treeNew })],
        ["POST", `/git/commits$`, ok(answer)],
      ]);
      await assert.rejects(
        () => publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "chore(release): v1.3.0", files: FILES, token: "t", fetchImpl }),
        (error) => {
          assert.ok(error instanceof ReleaseBranchError);
          assert.match(error.message, /^release-branch api: the created commit carries no usable sha; input=\/git\/commits; /);
          return true;
        },
      );
      assert.ok(record.filter((entry) => entry.path === "/git/refs" || entry.method === "PATCH").length === 0, "no branch ref may be written for a commit with no usable sha");
    });
  }

  it("refuses, typed, a tip commit that cannot be read, before any blob or tree is posted", async () => {
    const { fetchImpl, record } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, ok({ object: { sha: shaTip } })],
      ["GET", `/git/commits/${shaTip}$`, async () => ({ ok: false, status: 500, json: async () => ({ message: "Server Error" }) })],
      // Routable on purpose: an order that posts the blobs and the tree
      // before reading the tip must fail the assertion below, not the
      // fake's route table.
      ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeBase })],
      ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
      ["POST", `/git/trees$`, ok({ sha: treeNew })],
    ]);
    await assert.rejects(
      () => publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "m", files: FILES, token: "t", fetchImpl }),
      (error) => {
        assert.ok(error instanceof ReleaseBranchError);
        assert.match(error.message, /^release-branch api: the tip tree read request answered 500/);
        return true;
      },
    );
    assert.equal(record.filter((entry) => entry.method === "POST").length, 0, "nothing is posted before the tip's tree has been read: an unreadable tip must leave no unreferenced blob or tree behind");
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

  it("refuses a lost update race after the patch (the ref no longer points at the new commit), typed", async () => {
    let reads = 0;
    const { fetchImpl } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, () => {
        reads += 1;
        return ok({ object: { sha: reads === 1 ? shaTip : shaNewer } })();
      }],
      ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeBase })],
      ["GET", `/git/commits/${shaTip}$`, ok({ tree_sha: treeOld })],
      ["POST", `/git/blobs$`, ok({ sha: "9".repeat(40) })],
      ["POST", `/git/trees$`, ok({ sha: treeNew })],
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

// The defect the suite below pins: a refresh built the new commit's TREE
// from the stale release tip while naming the base tip as its second parent.
// A pull request's diff is measured from the merge base - here the base tip
// itself - so the pull request showed every path as the OLDER main had it
// (files that reached the base after the cut reverted, removed files
// resurrected), and the squash merge, which takes the head's tree while the
// base tip is the merge base, would have applied exactly that. The
// property, for ANY existing release tip: the base tip is the refreshed
// head or one of its ancestors, and compare(base, head) touches only the
// release files.

// fakeGitHub - a STATEFUL fake of the git-data REST surface the publisher
// writes through: blobs; trees as flat path -> blob maps that grow from
// base_tree the way the trees API documents (the base's entries, then the
// posted ones); commits (a tree and parents); refs, carrying the
// fast-forward rule of a non-forced PATCH. Object shas derive from the
// object's content, as git's do, so two equal trees share one sha and a
// re-post of an existing object creates nothing (`written` counts only the
// objects a call created). A test seeds a history, runs the publisher and
// reads the tree of ANY commit back - the pull request's "files changed"
// view, at the tree level. Every call is recorded as { method, path, body }.
function fakeGitHub() {
  const blobs = new Map();
  const trees = new Map();
  const commits = new Map();
  const refs = new Map();
  const record = [];
  const written = { blobs: 0, trees: 0, commits: 0 };
  const objectSha = (kind, text) => createHash("sha1").update(`${kind}\0${text}`).digest("hex");
  const commitSha = (tree, parents) => objectSha("commit", `${tree}\n${parents.join("\n")}`);
  // putBlob / putTree - content-addressed stores; `count` says whether a new
  // object counts as written by the run (seeding does not).
  const putBlob = (content, count = true) => {
    const sha = objectSha("blob", content);
    if (blobs.has(sha) === false) {
      blobs.set(sha, content);
      if (count) written.blobs += 1;
    }
    return sha;
  };
  const putTree = (entries, count = true) => {
    const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const sha = objectSha("tree", sorted.map(([path, blob]) => `${path} ${blob}`).join("\n"));
    if (trees.has(sha) === false) {
      trees.set(sha, new Map(sorted));
      if (count) written.trees += 1;
    }
    return sha;
  };
  // contentsAt - a commit's full tree as path -> content (null for an
  // unknown sha).
  const contentsAt = (sha) => {
    const tree = trees.get(commits.get(sha)?.tree);
    return tree === undefined ? null : new Map([...tree].map(([path, blob]) => [path, blobs.get(blob)]));
  };
  // reaches - is `target` the commit `from` or one of its ancestors? The
  // walk covers every parent, merge commits included.
  const reaches = (from, target) => {
    const seen = new Set();
    for (const stack = [from]; stack.length > 0; ) {
      const at = stack.pop();
      if (at === target) return true;
      if (seen.has(at)) continue;
      seen.add(at);
      stack.push(...(commits.get(at)?.parents ?? []));
    }
    return false;
  };
  const fetchImpl = async (url, options = {}) => {
    const method = options.method ?? "GET";
    const request = new URL(url);
    const path = request.pathname.replace(/^\/repos\/o\/r/, "");
    const body = options.body === undefined ? undefined : JSON.parse(options.body);
    record.push({ method, path, body });
    const reply = (status, payload) => ({ ok: status < 300, status, json: async () => payload });
    const notFound = () => reply(404, { message: "Not Found" });
    const ref = /^\/git\/ref\/heads\/(.+)$/.exec(path);
    if (method === "GET" && ref !== null) {
      const sha = refs.get(ref[1]);
      return sha === undefined ? notFound() : reply(200, { object: { sha, type: "commit" } });
    }
    const file = /^\/contents\/(.+)$/.exec(path);
    if (method === "GET" && file !== null) {
      const content = contentsAt(request.searchParams.get("ref"))?.get(file[1]);
      return content === undefined ? notFound() : reply(200, { content: Buffer.from(content, "utf8").toString("base64"), encoding: "base64" });
    }
    const commit = /^\/git\/commits\/([0-9a-f]{40})$/.exec(path);
    if (method === "GET" && commit !== null) {
      const found = commits.get(commit[1]);
      return found === undefined ? notFound() : reply(200, { sha: commit[1], tree: { sha: found.tree }, parents: found.parents.map((sha) => ({ sha })) });
    }
    if (method === "POST" && path === "/git/blobs") return reply(201, { sha: putBlob(body.content) });
    if (method === "POST" && path === "/git/trees") {
      const base = trees.get(body.base_tree);
      if (base === undefined) throw new Error(`fakeGitHub: the tree POST names an unknown base_tree (${body.base_tree})`);
      const entries = new Map(base);
      for (const entry of body.tree) entries.set(entry.path, entry.sha);
      return reply(201, { sha: putTree([...entries]) });
    }
    if (method === "POST" && path === "/git/commits") {
      if (trees.has(body.tree) === false || body.parents.some((sha) => commits.has(sha) === false)) return reply(422, { message: "Validation Failed" });
      const sha = commitSha(body.tree, body.parents);
      if (commits.has(sha) === false) {
        commits.set(sha, { tree: body.tree, parents: body.parents });
        written.commits += 1;
      }
      return reply(201, { sha });
    }
    if (method === "POST" && path === "/git/refs") {
      const name = /^refs\/heads\/(.+)$/.exec(body.ref)?.[1];
      if (name === undefined || refs.has(name)) return reply(422, { message: "Reference already exists" });
      refs.set(name, body.sha);
      return reply(201, { ref: body.ref });
    }
    const refToUpdate = /^\/git\/refs\/heads\/(.+)$/.exec(path);
    if (method === "PATCH" && refToUpdate !== null) {
      const current = refs.get(refToUpdate[1]);
      if (current === undefined) return notFound();
      if (body.force !== true && reaches(body.sha, current) === false) return reply(422, { message: "Update is not a fast forward" });
      refs.set(refToUpdate[1], body.sha);
      return reply(200, { object: { sha: body.sha, type: "commit" } });
    }
    throw new Error(`fakeGitHub: no route for ${method} ${path}`);
  };
  return {
    fetchImpl,
    record,
    commits,
    refs,
    written,
    contentsAt,
    reaches,
    // seed - one commit over a full path -> content map, on the given
    // parents; answers the commit's sha.
    seed: (files, parents = []) => {
      const tree = putTree(Object.entries(files).map(([path, content]) => [path, putBlob(content, false)]), false);
      const sha = commitSha(tree, parents);
      commits.set(sha, { tree, parents });
      return sha;
    },
  };
}

// The suite's one repository: main moves once after the release branch was
// cut, in the three ways a stale release tree would revert or resurrect - a
// changed file, a deleted file and an added file. RELEASE is this run's
// release content; EARLIER_RELEASE is what a tip cut before the last merged
// pull request carries.
const BRANCH = "release/v1.3.0";
const PACKAGE = (version) => `${JSON.stringify({ name: "opencode-x", version, license: "Apache-2.0" }, null, 2)}\n`;
const CHANGELOG = (block) => `# Changelog\n\n${block}`;
const OLDER_MAIN = { "package.json": PACKAGE("1.2.3"), "CHANGELOG.md": CHANGELOG("## [1.2.3] - 2026-12-01\n"), "src/app.mjs": "export const app = 1\n", "docs/guide.md": "# Guide\n" };
const MOVED_MAIN = { "package.json": PACKAGE("1.2.3"), "CHANGELOG.md": CHANGELOG("## [1.2.3] - 2026-12-01\n"), "src/app.mjs": "export const app = 2\n", "src/extra.mjs": "export const extra = 1\n" };
const RELEASE = { "package.json": PACKAGE("1.3.0"), "CHANGELOG.md": CHANGELOG("## [1.3.0] - 2026-12-21\n\n### Fixed\n\n- a rider (#8)\n") };
const EARLIER_RELEASE = { "package.json": PACKAGE("1.3.0"), "CHANGELOG.md": CHANGELOG("## [1.3.0] - 2026-12-21\n") };
const RELEASE_FILES = Object.entries(RELEASE).map(([path, content]) => ({ path, content }));
const HAND_EDIT = "export const app = 3 // a hand edit\n";

// The existing tips, built on a fake and its two main shas.
// STALE_TIP - the branch as this publisher's create arm cut it, before main
// moved.
const STALE_TIP = (gh, { olderMain }) => gh.seed({ ...OLDER_MAIN, ...EARLIER_RELEASE }, [olderMain]);
// PRE_FIX_REFRESH - what the pre-fix publisher wrote on a refresh against
// the CURRENT main: the stale tip as the first parent, the base as the
// second, and the stale tip's tree under the release files. Its ancestry
// looks current; its tree is the older main's.
const PRE_FIX_REFRESH = (gh, { olderMain, main }) => gh.seed({ ...OLDER_MAIN, ...RELEASE }, [STALE_TIP(gh, { olderMain }), main]);
// HAND_EDIT_ON_BASE / HAND_EDIT_PAST_TIP - a change outside the release
// files that only the release branch carries: on a commit parented on the
// base itself, and on a commit past a tip this publisher wrote.
const HAND_EDIT_ON_BASE = (gh, { main }) => gh.seed({ ...MOVED_MAIN, ...RELEASE, "src/app.mjs": HAND_EDIT }, [main]);
const HAND_EDIT_PAST_TIP = (gh, { main }) => gh.seed({ ...MOVED_MAIN, ...RELEASE, "src/app.mjs": HAND_EDIT }, [gh.seed({ ...MOVED_MAIN, ...RELEASE }, [main])]);

// scenario - the fake seeded with the older main and a `main` (MOVED_MAIN
// unless `mainFiles` says otherwise), the release branch ref at `tip` (a sha
// or a function of the fake and the two main shas; null leaves the branch
// absent). `before` is the branch's tip before the run; `run` is one
// publisher call for RELEASE_FILES against that main.
function scenario({ mainFiles = MOVED_MAIN, tip }) {
  const gh = fakeGitHub();
  const olderMain = gh.seed(OLDER_MAIN);
  const main = gh.seed(mainFiles, [olderMain]);
  if (tip !== null) gh.refs.set(BRANCH, typeof tip === "function" ? tip(gh, { olderMain, main }) : tip);
  const before = gh.refs.get(BRANCH) ?? null;
  const run = () => publishReleaseBranch({ repo: "o/r", branch: BRANCH, baseSha: main, message: "chore(release): v1.3.0", files: RELEASE_FILES, token: "t", fetchImpl: gh.fetchImpl });
  return { gh, olderMain, main, before, run };
}

// touchedPaths - the paths whose content differs (or exists on one side
// only) between two commits' trees: compare(shaA, shaB).
function touchedPaths(gh, shaA, shaB) {
  const before = gh.contentsAt(shaA);
  const after = gh.contentsAt(shaB);
  return [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
}

// assertReleaseDiffOnly - the property, at the tree level: the base tip is
// the head or one of its ancestors (so the pull request's three-dot diff is
// the two-dot diff below), that diff names no path outside the release
// files, and every release file carries exactly the given content at the
// head.
function assertReleaseDiffOnly(gh, main, head, what) {
  assert.ok(gh.reaches(head, main), `${what}: the base tip must be the head or one of its ancestors`);
  const touched = touchedPaths(gh, main, head);
  const foreign = touched.filter((path) => RELEASE_FILES.every((file) => file.path !== path));
  assert.deepEqual(foreign, [], `${what}: compare(base, head) must touch only the release files; touched: ${touched.join(", ") || "(nothing)"}`);
  const headFiles = gh.contentsAt(head);
  for (const { path, content } of RELEASE_FILES) assert.equal(headFiles.get(path), content, `${what}: ${path} must carry the release content at the head`);
}

// scratchGit - ONE throwaway git repository for this file (removed with the
// other scratch directories) that materializes the fake's commit graphs:
// each blob through hash-object, each commit's full tree through the index
// and write-tree, each commit through commit-tree - so git itself computes
// the ancestry, the diff and the merge. The environment is the minimal
// hermetic one the repository's hook tests use: no inherited GIT_* control
// variable can redirect a write into another repository, and no global or
// system config (a commit.gpgsign, for one) reaches the throwaway commits.
let scratch = null;
function scratchGit() {
  scratch ??= (() => {
    const dir = makeTempDir("release-branch-graph");
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_SYSTEM: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "release-kit test",
      GIT_AUTHOR_EMAIL: "release-kit@test.invalid",
      GIT_AUTHOR_DATE: "1770000000 +0000",
      GIT_COMMITTER_NAME: "release-kit test",
      GIT_COMMITTER_EMAIL: "release-kit@test.invalid",
      GIT_COMMITTER_DATE: "1770000000 +0000",
    };
    const run = (args, input) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", input, env });
      assert.equal(result.error, undefined, `git ${args[0]} could not start: ${result.error?.message ?? ""}`);
      return result;
    };
    // must - a helper call that has to succeed: its exit status is the
    // assertion, with the command and stderr in the message.
    const must = (args, input) => {
      const result = run(args, input);
      assert.equal(result.status, 0, `git ${args.join(" ")} failed (${result.status}): ${result.stderr}`);
      return result.stdout.trim();
    };
    must(["init", "--quiet"]);
    return { run, must };
  })();
  return scratch;
}

// assertGitAgrees - the same graph in real git: the base tip is an ancestor
// of the head (so the pull request's three-dot diff IS the two-dot diff the
// fake computed), git's three-dot diff names exactly the paths the fake
// found touched, and merging the head into the base yields the head's own
// tree (what a squash merge lands).
function assertGitAgrees(gh, main, head, what) {
  const { run, must } = scratchGit();
  const real = new Map();
  // Each commit rebuilds the index from scratch, so its own tree is written
  // BEFORE the walk descends into its parents; the ls-tree read-back guards
  // that the repository holds exactly the fake commit's paths.
  const write = (sha) => {
    if (real.has(sha)) return real.get(sha);
    must(["read-tree", "--empty"]);
    const entries = [...gh.contentsAt(sha)].map(([path, content]) => `100644 ${must(["hash-object", "-w", "--stdin"], content)}\t${path}\n`).join("");
    must(["update-index", "--index-info"], entries);
    const tree = must(["write-tree"]);
    assert.deepEqual(must(["ls-tree", "-r", "--name-only", tree]).split("\n").filter(Boolean).sort(), [...gh.contentsAt(sha).keys()].sort(), `${what}: the scratch repository's tree lists exactly the fake commit's paths`);
    const parents = gh.commits.get(sha).parents.map(write);
    const commit = must(["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", "release-kit test graph"]);
    real.set(sha, commit);
    return commit;
  };
  const base = write(main);
  const tip = write(head);
  const ancestor = run(["merge-base", "--is-ancestor", base, tip]);
  assert.equal(ancestor.status, 0, `${what}: the base tip must be an ancestor of the head: ${ancestor.stderr}`);
  // --no-renames keeps the name list equal to the per-path difference:
  // a deleted file and an added file that share a blob are never paired
  // into one name.
  const names = must(["diff", "--no-renames", "--name-only", `${base}...${tip}`]).split("\n").filter(Boolean).sort();
  assert.deepEqual(names, touchedPaths(gh, main, head), `${what}: git's diff base...head must name exactly the paths the fake found touched`);
  const merged = run(["merge-tree", "--write-tree", base, tip]);
  assert.equal(merged.status, 0, `${what}: git merge-tree must merge cleanly: ${merged.stderr}`);
  assert.equal(merged.stdout.split("\n")[0].trim(), must(["rev-parse", `${tip}^{tree}`]), `${what}: merging the head into the base yields the head's own tree (what a squash merge lands)`);
}

describe("the release pull request's diff equals only the release files (tree level, for any existing release tip)", () => {
  it("builds the refreshed commit's tree from MAIN's tip - the base tree plus exactly the release files - never from the stale tip", async () => {
    const { gh, main, before, run } = scenario({ tip: STALE_TIP });
    const result = await run();
    assert.equal(result.action, "updated");
    const expected = Object.entries({ ...MOVED_MAIN, ...RELEASE }).sort(([a], [b]) => (a < b ? -1 : 1));
    assert.deepEqual([...gh.contentsAt(result.commitSha)].sort(([a], [b]) => (a < b ? -1 : 1)), expected, "the refreshed tree is main's tip tree with the release files laid over it");
    const treeCreate = gh.record.find((call) => call.method === "POST" && call.path === "/git/trees");
    assert.equal(treeCreate.body.base_tree, gh.commits.get(main).tree, "the tree POST grows from the BASE commit's tree");
    assert.notEqual(treeCreate.body.base_tree, gh.commits.get(before).tree, "never from the stale release tip's tree");
    assertReleaseDiffOnly(gh, main, result.commitSha, "a stale tip");
    assertGitAgrees(gh, main, result.commitSha, "a stale tip");
  });

  it("decides the noop by CONTENT: the pre-fix publisher's stale refresh (the base among its parents) is refreshed, onto the base's tree plus exactly the release files", async () => {
    const { gh, main, before, run } = scenario({ tip: PRE_FIX_REFRESH });
    const result = await run();
    assert.equal(result.action, "updated", "ancestry that looks current must not keep a stale tree in place");
    const expected = Object.entries({ ...MOVED_MAIN, ...RELEASE }).sort(([a], [b]) => (a < b ? -1 : 1));
    assert.deepEqual([...gh.contentsAt(result.commitSha)].sort(([a], [b]) => (a < b ? -1 : 1)), expected, "the refreshed tree is the base tip's tree with the release files laid over it");
    assert.deepEqual(gh.commits.get(result.commitSha).parents, [before, main], "the old tip stays a parent (the first, to keep the branch's first-parent line): a fast-forward, never a force move");
    assertReleaseDiffOnly(gh, main, result.commitSha, "the pre-fix publisher's stale refresh");
    assertGitAgrees(gh, main, result.commitSha, "the pre-fix publisher's stale refresh");
  });

  it("carries no hand edit forward: a change outside the release files that only the release tip carried is gone from the refreshed head (it stays in the branch's history)", async () => {
    const { gh, main, before, run } = scenario({ tip: HAND_EDIT_ON_BASE });
    assert.equal(gh.contentsAt(before).get("src/app.mjs"), HAND_EDIT, "the tip carries the hand edit");
    const result = await run();
    assert.equal(result.action, "updated", "a tip whose release files are current but whose tree is not is refreshed");
    assert.equal(gh.contentsAt(result.commitSha).get("src/app.mjs"), MOVED_MAIN["src/app.mjs"], "the refreshed head carries main's file, not the hand edit");
    assert.ok(gh.reaches(result.commitSha, before), "the hand commit stays an ancestor of the refreshed head");
    assertReleaseDiffOnly(gh, main, result.commitSha, "a hand edit on the base");
    assertGitAgrees(gh, main, result.commitSha, "a hand edit on the base");
  });

  const cases = [
    { name: "a tip cut from the older main (a stale tree, the earlier release files)", tip: STALE_TIP, outcome: "updated" },
    { name: "the base tip itself", tip: (gh, { main }) => main, outcome: "updated" },
    { name: "a tip that already carries exactly the release files but was cut from the older main", tip: (gh, { olderMain }) => gh.seed({ ...OLDER_MAIN, ...RELEASE }, [olderMain]), outcome: "updated" },
    { name: "the pre-fix publisher's refresh against the current base (the base among its parents, the older main's tree under the release files)", tip: PRE_FIX_REFRESH, outcome: "updated" },
    { name: "a hand commit on the base itself carrying a change outside the release files", tip: HAND_EDIT_ON_BASE, outcome: "updated" },
    { name: "a hand commit on top of a correct tip (the base is a grandparent, not a parent)", tip: HAND_EDIT_PAST_TIP, outcome: "updated" },
    {
      name: "a stale tip, when the release files already equal the base's contents",
      mainFiles: { ...MOVED_MAIN, ...RELEASE },
      tip: (gh, { olderMain }) => gh.seed({ ...OLDER_MAIN, ...RELEASE }, [olderMain]),
      outcome: "updated",
    },
    { name: "absent (the create arm)", tip: null, outcome: "created" },
    { name: "a tip this publisher created at the current base, carrying the release files", tip: (gh, { main }) => gh.seed({ ...MOVED_MAIN, ...RELEASE }, [main]), outcome: "noop" },
    {
      name: "a tip this publisher refreshed against the current base, carrying the release files",
      tip: (gh, { olderMain, main }) => gh.seed({ ...MOVED_MAIN, ...RELEASE }, [STALE_TIP(gh, { olderMain }), main]),
      outcome: "noop",
    },
    { name: "the base tip itself, when the release files already equal the base's contents", mainFiles: { ...MOVED_MAIN, ...RELEASE }, tip: (gh, { main }) => main, outcome: "noop" },
    { name: "absent, when the release files already equal the base's contents", mainFiles: { ...MOVED_MAIN, ...RELEASE }, tip: null, outcome: "nothing-to-release" },
    // The nothing-to-release refusal needs EVERY release file to equal the
    // base's contents: one row per release file in which that file alone
    // still differs (the others already equal the base) - each must create
    // the branch, never refuse.
    ...RELEASE_FILES.map(({ path }, index) => ({
      name: `absent, when only ${path} still differs from the base's contents (the nothing-to-release refusal needs every release file to match)`,
      mainFiles: { ...MOVED_MAIN, ...Object.fromEntries(RELEASE_FILES.filter((_, other) => other !== index).map(({ path: at }) => [at, RELEASE[at]])) },
      tip: null,
      outcome: "created",
    })),
  ];
  for (const { name, tip, outcome, mainFiles } of cases) {
    it(`keeps the property when the existing release tip is ${name}`, async () => {
      const { gh, main, before, run } = scenario({ mainFiles, tip });
      if (outcome === "nothing-to-release") {
        await assert.rejects(run(), (error) => {
          assert.ok(error instanceof ReleaseBranchError);
          assert.match(error.message, /^release-branch nothing-to-release: /);
          return true;
        });
        assert.ok(gh.record.every((call) => call.method === "GET"), `${name}: the refusal fires before any write`);
        return;
      }
      const result = await run();
      assert.equal(result.action, outcome, `${name}: the answered action`);
      if (outcome === "noop") {
        assert.equal(result.commitSha, before, `${name}: the tip stays`);
        assert.equal(gh.refs.get(BRANCH), before, `${name}: the ref is not written`);
        assert.deepEqual(gh.written, { blobs: 0, trees: 0, commits: 0 }, `${name}: the noop leaves nothing new behind - the blobs and the tree it builds are the tip's own objects`);
      } else {
        assert.equal(gh.refs.get(BRANCH), result.commitSha, `${name}: the branch ref names the answered commit`);
        const expected = outcome === "created" || before === main ? [main] : [before, main];
        assert.deepEqual(gh.commits.get(result.commitSha).parents, expected, `${name}: the parents are the tip, then the base`);
      }
      assertReleaseDiffOnly(gh, main, result.commitSha, name);
      if (outcome !== "noop") assertGitAgrees(gh, main, result.commitSha, name);
    });
  }
});
