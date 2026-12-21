// Behavior of scripts/release/release-branch.mjs: the API-only release-branch
// publisher (the git-facing equivalent of the sibling repos'
// publish_release_branch machinery, rebuilt on the REST API): a branch is
// created once at the base commit or fast-forwarded by construction (the new
// commit's parents name the current tip), never force-moved; a tip that
// already carries exactly the given contents is the read-only noop of an
// idempotent re-run ONLY when it was written against the current base; an
// absent branch whose files equal the base's contents is the typed
// nothing-to-release refusal; a lost update race is refused typed after
// re-reading the ref. Every commit written carries the BASE tip's tree plus
// the release files, so the release pull request's diff (and its squash
// merge) is exactly the release files whatever the existing tip was - the
// property the tree-level suite below proves through a stateful fake of the
// git-data surface, then cross-checks through real git on a scratch
// repository. Every GitHub call rides an injected fetch; no test reaches the
// network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
      ["GET", `/git/commits/${shaBase}$`, ok({ tree_sha: treeBase })],
      // Routable on purpose: a refresh that reads the stale tip for its tree
      // must fail the assertions below, not the fake's route table.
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
    const tree = record.find((entry) => entry.path === "/git/trees");
    assert.equal(tree.body.base_tree, treeBase, "the refreshed tree grows from the BASE commit's tree");
    assert.ok(!record.some((entry) => entry.path === `/git/commits/${shaTip}`), "a refresh never reads the stale tip for its tree");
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
    assert.equal(record.find((entry) => entry.path === "/git/trees").body.base_tree, treeOld, "the tree grows from the base commit's tree here too");
  });

  it("is a read-only noop when the tip already carries exactly the given contents and was written against the current base (idempotent re-run)", async () => {
    const { fetchImpl, record } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, ok({ object: { sha: shaTip } })],
      ["GET", `/contents/package\\.json`, contents(FILES[0].content)],
      ["GET", `/contents/CHANGELOG\\.md`, contents(FILES[1].content)],
      ["GET", `/git/commits/${shaTip}$`, ok({ tree_sha: treeOld, parents: [{ sha: shaBase }] })],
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
    assert.ok(record.some((entry) => entry.path === `/git/commits/${shaTip}`), "the noop reads the tip's parents: only a tip written against the current base is left in place");
    assert.equal(record.filter((entry) => entry.method === "PATCH").length, 0, "a noop never writes");
    assert.equal(record.filter((entry) => entry.method === "POST").length, 0, "a noop creates no blobs, trees or commits");
  });

  it("refuses, typed, a tip commit whose answer carries no parents list (the noop check cannot be made)", async () => {
    const { fetchImpl } = fakeApi([
      ["GET", `/git/ref/heads/release/v1\\.3\\.0$`, ok({ object: { sha: shaTip } })],
      ["GET", `/contents/package\\.json`, contents(FILES[0].content)],
      ["GET", `/contents/CHANGELOG\\.md`, contents(FILES[1].content)],
      ["GET", `/git/commits/${shaTip}$`, ok({ tree_sha: treeOld })],
    ]);
    await assert.rejects(
      () => publishReleaseBranch({ repo: "o/r", branch: "release/v1.3.0", baseSha: shaBase, message: "m", files: FILES, token: "t", fetchImpl }),
      (error) => {
        assert.ok(error instanceof ReleaseBranchError);
        assert.match(error.message, /^release-branch api: the tip commit carries no parents list; input=b{40}; /);
        return true;
      },
    );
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
      ["GET", `/git/commits/[0-9a-f]{40}$`, ok({ tree_sha: treeOld })],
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
      ["GET", `/git/commits/[0-9a-f]{40}$`, ok({ tree_sha: treeOld })],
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

// The defect the suite below pins: a refresh built the new commit's TREE
// from the stale release tip while naming the base tip as its second parent.
// A pull request's diff is measured from the merge base - here the base tip
// itself - so the pull request showed every path as the OLDER main had it
// (files that reached the base after the cut reverted, removed files
// resurrected), and the squash merge, which takes the head's tree, would
// have applied exactly that. The property, for ANY existing release tip:
// the base tip is the refreshed head or one of its ancestors, and
// compare(base, head) touches only the release files.

// fakeGitHub - a STATEFUL fake of the git-data REST surface the publisher
// writes through: blobs; trees as flat path -> blob maps that grow from
// base_tree the way the trees API documents (the base's entries, then the
// posted ones); commits (a tree and parents); refs, carrying the
// fast-forward rule of a non-forced PATCH. Object shas derive from the
// object's content, as git's do, so two equal trees share one sha. A test
// seeds a history, runs the publisher and reads the tree of ANY commit back
// - the pull request's "files changed" view, at the tree level. Every call
// is recorded as { method, path, body }.
function fakeGitHub() {
  const blobs = new Map();
  const trees = new Map();
  const commits = new Map();
  const refs = new Map();
  const record = [];
  const objectSha = (kind, text) => createHash("sha1").update(`${kind}\0${text}`).digest("hex");
  const commitSha = (tree, parents) => objectSha("commit", `${tree}\n${parents.join("\n")}`);
  const putBlob = (content) => {
    const sha = objectSha("blob", content);
    blobs.set(sha, content);
    return sha;
  };
  const putTree = (entries) => {
    const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const sha = objectSha("tree", sorted.map(([path, blob]) => `${path} ${blob}`).join("\n"));
    trees.set(sha, new Map(sorted));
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
      commits.set(sha, { tree: body.tree, parents: body.parents });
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
    contentsAt,
    reaches,
    // seed - one commit over a full path -> content map, on the given
    // parents; answers the commit's sha.
    seed: (files, parents = []) => {
      const tree = putTree(Object.entries(files).map(([path, content]) => [path, putBlob(content)]));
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
const STALE_TIP = (gh, { olderMain }) => gh.seed({ ...OLDER_MAIN, ...EARLIER_RELEASE }, [olderMain]);

// refresh - the fake seeded with the older main and a `main` (MOVED_MAIN
// unless `mainFiles` says otherwise), the release branch ref at `tip` (a sha
// or a function of the fake and the two main shas; null leaves the branch
// absent), then one publisher run for RELEASE_FILES against that main.
// `before` is the branch's tip before the run.
async function refresh({ mainFiles = MOVED_MAIN, tip }) {
  const gh = fakeGitHub();
  const olderMain = gh.seed(OLDER_MAIN);
  const main = gh.seed(mainFiles, [olderMain]);
  if (tip !== null) gh.refs.set(BRANCH, typeof tip === "function" ? tip(gh, { olderMain, main }) : tip);
  const before = gh.refs.get(BRANCH) ?? null;
  const result = await publishReleaseBranch({ repo: "o/r", branch: BRANCH, baseSha: main, message: "chore(release): v1.3.0", files: RELEASE_FILES, token: "t", fetchImpl: gh.fetchImpl });
  return { gh, olderMain, main, before, result };
}

// assertReleaseDiffOnly - the property, at the tree level: the base tip is
// the refreshed head or one of its ancestors (so the pull request's
// three-dot diff is the two-dot diff below), that diff names no path
// outside the release files, and every release file carries exactly the
// given content at the head.
function assertReleaseDiffOnly(gh, main, head, what) {
  assert.ok(gh.reaches(head, main), `${what}: the base tip must be the head or one of its ancestors`);
  const before = gh.contentsAt(main);
  const after = gh.contentsAt(head);
  const touched = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
  const foreign = touched.filter((path) => RELEASE_FILES.every((file) => file.path !== path));
  assert.deepEqual(foreign, [], `${what}: compare(base, head) must touch only the release files; touched: ${touched.join(", ") || "(nothing)"}`);
  for (const { path, content } of RELEASE_FILES) assert.equal(after.get(path), content, `${what}: ${path} must carry the release content at the head`);
}

// inGit - the fake's commit graph written into a scratch git repository:
// each blob through hash-object, each commit's full tree through the index
// and write-tree, each commit through commit-tree on one fixed identity and
// date. Answers a git runner and the fake sha -> real sha writer, so git
// itself computes the ancestry, the merge and the diff.
function inGit(gh) {
  const dir = makeTempDir("release-branch-graph");
  const identity = { GIT_AUTHOR_NAME: "release-kit test", GIT_AUTHOR_EMAIL: "release-kit@test.invalid", GIT_COMMITTER_NAME: "release-kit test", GIT_COMMITTER_EMAIL: "release-kit@test.invalid" };
  const env = { ...process.env, ...identity, GIT_AUTHOR_DATE: "1770000000 +0000", GIT_COMMITTER_DATE: "1770000000 +0000" };
  const git = (args, input) => {
    const run = spawnSync("git", args, { cwd: dir, encoding: "utf8", input, env });
    assert.equal(run.error, undefined, `git ${args[0]} could not start: ${run.error?.message ?? ""}`);
    return run;
  };
  git(["init", "--quiet"]);
  const real = new Map();
  // The commit's own tree is written BEFORE the walk descends into its
  // parents: each commit rebuilds the index from scratch, so the index must
  // hold exactly this commit's entries at write-tree time.
  const write = (sha) => {
    if (real.has(sha)) return real.get(sha);
    git(["read-tree", "--empty"]);
    const entries = [...gh.contentsAt(sha)].map(([path, content]) => `100644 ${git(["hash-object", "-w", "--stdin"], content).stdout.trim()}\t${path}\n`).join("");
    git(["update-index", "--index-info"], entries);
    const tree = git(["write-tree"]).stdout.trim();
    assert.deepEqual(git(["ls-tree", "-r", "--name-only", tree]).stdout.split("\n").filter(Boolean).sort(), [...gh.contentsAt(sha).keys()].sort(), "the scratch repository's tree lists exactly the fake commit's paths");
    const parents = gh.commits.get(sha).parents.map(write);
    const commit = git(["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", "release-kit test graph"]);
    real.set(sha, commit.stdout.trim());
    return commit.stdout.trim();
  };
  return { git, write };
}

describe("the release pull request's diff equals only the release files (tree level, for any existing release tip)", () => {
  it("builds the refreshed commit's tree from MAIN's tip - the base tree plus exactly the release files - never from the stale tip", async () => {
    const { gh, main, before, result } = await refresh({ tip: STALE_TIP });
    assert.equal(result.action, "updated");
    const expected = Object.entries({ ...MOVED_MAIN, ...RELEASE }).sort(([a], [b]) => (a < b ? -1 : 1));
    assert.deepEqual([...gh.contentsAt(result.commitSha)].sort(([a], [b]) => (a < b ? -1 : 1)), expected, "the refreshed tree is main's tip tree with the release files laid over it");
    const treeCreate = gh.record.find((call) => call.method === "POST" && call.path === "/git/trees");
    assert.equal(treeCreate.body.base_tree, gh.commits.get(main).tree, "the tree POST grows from the BASE commit's tree");
    assert.notEqual(treeCreate.body.base_tree, gh.commits.get(before).tree, "never from the stale release tip's tree");
  });

  const existingTips = [
    { name: "a tip cut from the older main (a stale tree, the earlier release files)", tip: STALE_TIP, action: "updated" },
    { name: "the base tip itself", tip: (gh, { main }) => main, action: "updated" },
    { name: "a tip that already carries exactly the release files but was cut from the older main", tip: (gh, { olderMain }) => gh.seed({ ...OLDER_MAIN, ...RELEASE }, [olderMain]), action: "updated" },
    {
      name: "a hand commit on top of a correct tip (the base is a grandparent, not a parent)",
      tip: (gh, { main }) => {
        const created = gh.seed({ ...MOVED_MAIN, ...RELEASE }, [main]);
        return gh.seed({ ...MOVED_MAIN, ...RELEASE, "src/app.mjs": "export const app = 3 // a hand edit\n" }, [created]);
      },
      action: "updated",
    },
    { name: "a tip this publisher created at the current base, carrying the release files", tip: (gh, { main }) => gh.seed({ ...MOVED_MAIN, ...RELEASE }, [main]), action: "noop" },
    {
      name: "a tip this publisher refreshed against the current base, carrying the release files",
      tip: (gh, { olderMain, main }) => gh.seed({ ...MOVED_MAIN, ...RELEASE }, [STALE_TIP(gh, { olderMain }), main]),
      action: "noop",
    },
    {
      name: "the base tip itself, when the release files already equal the base's contents",
      mainFiles: { ...MOVED_MAIN, ...RELEASE },
      tip: (gh, { main }) => main,
      action: "noop",
    },
  ];
  for (const { name, tip, action, mainFiles } of existingTips) {
    it(`keeps the property when the existing release tip is ${name}`, async () => {
      const { gh, main, before, result } = await refresh({ mainFiles, tip });
      assert.equal(result.action, action, `${name}: the answered action`);
      if (action === "noop") {
        assert.equal(result.commitSha, before, `${name}: the tip stays`);
        assert.ok(gh.record.every((call) => call.method === "GET"), `${name}: a noop writes nothing`);
      } else {
        assert.equal(gh.refs.get(BRANCH), result.commitSha, `${name}: the branch ref moves to the answered commit`);
        assert.deepEqual(gh.commits.get(result.commitSha).parents, before === main ? [main] : [before, main], `${name}: the refreshed commit's parents are the tip, then the base`);
      }
      assertReleaseDiffOnly(gh, main, result.commitSha, name);
    });
  }

  it("refreshes a stale tip onto the base's OWN tree when the release files already equal the base's contents (the pull request goes empty)", async () => {
    const { gh, olderMain, main, result } = await refresh({ mainFiles: { ...MOVED_MAIN, ...RELEASE }, tip: (gh, { olderMain }) => gh.seed({ ...OLDER_MAIN, ...RELEASE }, [olderMain]) });
    assert.equal(result.action, "updated", "a stale tip is refreshed even with no content difference against the base");
    assert.equal(gh.commits.get(result.commitSha).tree, gh.commits.get(main).tree, "the refreshed tree IS the base tip's tree");
    assertReleaseDiffOnly(gh, main, result.commitSha, "the release files equal the base's contents");
  });

  it("is confirmed by git itself: base is an ancestor of the refreshed head, the three-dot diff names only the release files, and the merge into the base is the head's own tree", async () => {
    const { gh, main, result } = await refresh({ tip: STALE_TIP });
    const { git, write } = inGit(gh);
    const base = write(main);
    const head = write(result.commitSha);
    assert.equal(git(["merge-base", "--is-ancestor", base, head]).status, 0, "the base tip is an ancestor of the refreshed head (the pull request's diff measures from it)");
    assert.deepEqual(
      git(["diff", "--no-renames", "--name-only", `${base}...${head}`]).stdout.split("\n").filter(Boolean).sort(),
      RELEASE_FILES.map((file) => file.path).sort(),
      "git diff base...head names exactly the release files",
    );
    const merged = git(["merge-tree", "--write-tree", base, head]);
    assert.equal(merged.status, 0, `git merge-tree must merge cleanly: ${merged.stderr}`);
    assert.equal(merged.stdout.split("\n")[0].trim(), git(["rev-parse", `${head}^{tree}`]).stdout.trim(), "merging the refreshed head into the base yields the head's own tree: the squash merge changes exactly the release files");
  });
});
