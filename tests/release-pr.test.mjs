// Behavior of scripts/release/release-pr.mjs: the release-PR orchestrator -
// the head commit's conventional commits since the last release tag rank to
// the max bump, the plan comes from the shared semver machinery
// (conventional-commit.mjs), the release PR carries the bumped package.json
// and the house changelog block, and the branch publish and PR create ride
// the REST API. Skips are structured results (release commit, empty range),
// never silent. Every call rides an injected fetch; no test reaches the
// network or git. The pure pieces (planRelease, buildReleasePrContents) are
// asserted separately from the API walk.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import { join } from "node:path";

import { cleanupScratch, makeTempDir } from "./helpers/fixtures.mjs";
import { planRelease, buildReleasePrContents, runReleasePr, ReleasePrError } from "../scripts/release/release-pr.mjs";

after(cleanupScratch);

const sha = (ch) => ch.repeat(40);

const PACKAGE = (version) => JSON.stringify({ name: "opencode-x", version, license: "Apache-2.0" }, null, 2) + "\n";

describe("planRelease (the max-bump plan over the commit range)", () => {
  it("ranks the highest bump across the range (a fix cannot pull a feat down)", () => {
    const plan = planRelease({
      title: "fix: one more thing (#8)",
      currentVersion: "1.2.3",
      tagPrefix: "v",
      commitSubjects: ["feat: the headline (#7)", "fix: a rider (#8)"],
    });
    assert.deepEqual(
      { bump: plan.bump, currentVersion: plan.currentVersion, nextVersion: plan.nextVersion, tag: plan.tag },
      { bump: "minor", currentVersion: "1.2.3", nextVersion: "1.3.0", tag: "v1.3.0" },
    );
  });

  it("takes a major over everything", () => {
    const plan = planRelease({ title: "docs: x (#9)", currentVersion: "1.2.3", tagPrefix: "v", commitSubjects: ["fix: y", "feat!: z"] });
    assert.equal(plan.bump, "major");
    assert.deepEqual({ nextVersion: plan.nextVersion, tag: plan.tag }, { nextVersion: "2.0.0", tag: "v2.0.0" });
  });

  it("falls to patch when only patch types are present", () => {
    const plan = planRelease({ title: "chore: tidy (#4)", currentVersion: "1.2.3", tagPrefix: "v", commitSubjects: ["chore: a", "docs: b"] });
    assert.deepEqual({ bump: plan.bump, nextVersion: plan.nextVersion }, { bump: "patch", nextVersion: "1.2.4" });
  });

  it("refuses a non-conventional subject in the range, typed (the pr-title check owns subjects)", () => {
    assert.throws(
      () => planRelease({ title: "feat: ok", currentVersion: "1.2.3", tagPrefix: "v", commitSubjects: ["Merge pull request #7"] }),
      (error) => {
        assert.ok(error instanceof ReleasePrError);
        assert.match(error.message, /^release-pr title: /);
        assert.ok(error.message.includes("Merge pull request #7"), error.message);
        return true;
      },
    );
  });

  it("refuses a branch prefix without its trailing slash, typed", async () => {
    const shaM = sha("a");
    const { fetchImpl } = fakeApi([[`GET /git/ref/heads/main`, ok({ object: { sha: shaM } })]]);
    await assert.rejects(
      () => runReleasePr({ ...RUN, branchPrefix: "release", fetchImpl }),
      (error) => {
        assert.ok(error instanceof ReleasePrError);
        assert.match(error.message, /^release-pr branch-prefix: /);
        assert.match(error.message, /remediation=pass the scope's declared prefix/);
        return true;
      },
    );
  });

  it("refuses a bad tag prefix, typed", async () => {
    await assert.rejects(
      () => runReleasePr({ ...RUN, tagPrefix: "", fetchImpl: async () => { throw new Error("no api call may happen"); } }),
      (error) => {
        assert.ok(error instanceof ReleasePrError);
        assert.match(error.message, /^release-pr tag-prefix: /);
        return true;
      },
    );
  });

  it("refuses a non-conventional HEAD title, typed", () => {
    assert.throws(() => planRelease({ title: "not conventional", currentVersion: "1.2.3", tagPrefix: "v", commitSubjects: ["feat: ok"] }), /release-pr title: /);
  });

  it("refuses an untagged release commit inside the range, typed (tags are the release coordinates)", () => {
    assert.throws(
      () => planRelease({ title: "feat: ok", currentVersion: "1.2.3", tagPrefix: "v", commitSubjects: ["chore(release): v1.2.4 (#6)", "feat: ok"] }),
      /release-pr release-commit: /,
    );
  });

  it("refuses an empty range by answering a structured skip", () => {
    const plan = planRelease({ title: "feat: ok", currentVersion: "1.2.3", tagPrefix: "v", commitSubjects: [] });
    assert.deepEqual(plan, { action: "skip", reason: "no-commits" });
  });

  it("refuses a current version that is not strict semver, typed", () => {
    assert.throws(() => planRelease({ title: "feat: ok", currentVersion: "v1.2.3", tagPrefix: "v", commitSubjects: ["feat: ok"] }), /release-pr version-parse: /);
  });
});

describe("buildReleasePrContents (the release PR's file contents)", () => {
  const entries = [
    { number: 7, title: "feat: the headline" },
    { number: 8, title: "fix: a rider" },
    { number: 9, title: "chore: tidy the build" },
  ];

  it("sets the package.json version and prepends the house changelog block", () => {
    const files = buildReleasePrContents({
      currentPackageJson: PACKAGE("1.2.3"),
      currentChangelog: "# Changelog\n\n## [1.2.3] - 2026-12-01\n\n### Fixed\n\n- earlier (#1)\n",
      version: "1.3.0",
      date: "2026-12-13",
      entries,
    });
    const pkg = JSON.parse(files["package.json"]);
    assert.equal(pkg.version, "1.3.0");
    assert.equal(files["package.json"], PACKAGE("1.3.0"), "the file stays 2-space JSON with a trailing newline");
    assert.match(files["CHANGELOG.md"], /^# Changelog\n\n## \[1\.3\.0\] - 2026-12-13\n/);
    assert.match(files["CHANGELOG.md"], /### Added\n\n- the headline \(#7\)/);
    assert.match(files["CHANGELOG.md"], /### Fixed\n\n- a rider \(#8\)/);
    assert.match(files["CHANGELOG.md"], /### Maintenance\n\n- tidy the build \(#9\)/);
    assert.ok(files["CHANGELOG.md"].indexOf("1.3.0") < files["CHANGELOG.md"].indexOf("1.2.3"), "the new block sits on top");
  });

  it("seeds a changelog without an H1 below the house header", () => {
    const files = buildReleasePrContents({ currentPackageJson: PACKAGE("1.2.3"), currentChangelog: "old notes\n", version: "1.3.0", date: "2026-12-13", entries });
    assert.match(files["CHANGELOG.md"], /^# Changelog\n\n## \[1\.3\.0\]/);
    assert.ok(files["CHANGELOG.md"].endsWith("old notes\n") || files["CHANGELOG.md"].includes("\nold notes"), files["CHANGELOG.md"]);
  });

  it("excludes non-conventional PR titles from the block (the loader reports them)", () => {
    const files = buildReleasePrContents({
      currentPackageJson: PACKAGE("1.2.3"),
      currentChangelog: "",
      version: "1.3.0",
      date: "2026-12-13",
      entries: [...entries, { number: 10, title: "not conventional" }],
    });
    assert.ok(!files["CHANGELOG.md"].includes("#10)"), files["CHANGELOG.md"]);
  });

  it("refuses a package.json without a strict semver version, typed", () => {
    assert.throws(
      () => buildReleasePrContents({ currentPackageJson: '{"name":"x"}', currentChangelog: "", version: "1.3.0", date: "2026-12-13", entries: [] }),
      /release-pr version-file: /,
    );
    assert.throws(
      () => buildReleasePrContents({ currentPackageJson: "not json", currentChangelog: "", version: "1.3.0", date: "2026-12-13", entries: [] }),
      /release-pr version-file: /,
    );
  });
});

// The scripted fake of the REST surface runReleasePr walks. Routes match
// `${method} ${path}`; each answer may read the recorded calls.
function fakeApi(routes) {
  const record = [];
  const fetchImpl = async (url, options = {}) => {
    const path = String(url).replace(/^https:\/\/api\.github\.com\/repos\/o\/r/, "").replace(/\?ref=[0-9a-f]{40}$/, "");
    const method = options.method ?? "GET";
    record.push({ path, method, body: options.body === undefined ? undefined : JSON.parse(options.body) });
    const match = routes.find(([pattern]) => new RegExp(`^${pattern}$`).test(`${method} ${path}`));
    if (match === undefined) throw new Error(`fakeApi: no route for ${method} ${path}`);
    const [, answer] = match;
    return typeof answer === "function" ? answer(record) : answer();
  };
  return { fetchImpl, record };
}

const ok = (body) => async () => ({ ok: true, status: 200, json: async () => body });
const notFound = () => ({ ok: false, status: 404, json: async () => ({ message: "Not Found" }) });
const contents = (text) => ok({ content: Buffer.from(text, "utf8").toString("base64"), encoding: "base64" });

// The happy-path routes: main at shaM, last tag v1.2.3 at shaT, one feat and
// one fix merged since, package.json 1.2.3, an existing changelog.
function happyRoutes({ prAlreadyOpen = false, tagListing = ["v1.2.3"] } = {}) {
  const shaM = sha("a");
  const shaT = sha("3");
  const shaFeat = sha("f");
  const shaFix = sha("b");
  return {
    routes: [
      [`GET /git/ref/heads/main`, ok({ object: { sha: shaM } })],
      [`GET /git/ref/heads/release/v1\\.3\\.0$`, notFound],
      [`GET /git/commits/${shaM}$`, ok({ tree_sha: sha("1") })],
      [`POST /git/blobs$`, ok({ sha: sha("9") })],
      [`POST /git/trees$`, ok({ sha: sha("8") })],
      [`POST /git/commits$`, ok({ sha: sha("c") })],
      [`POST /git/refs$`, ok({ ref: "refs/heads/release/v1.3.0" })],
      [`GET /git/ref/tags/v1\\.2\\.3$`, ok({ object: { sha: shaT } })],
      [`GET /commits/[0-9a-f]{40}$`, ok({ commit: { committer: { date: "2026-12-01T00:00:00Z" } } })],
      [`GET /tags.*`, tagsPage(tagListing.map((name) => ({ name, commit: { sha: shaT } })))],
      [`GET /commits\\?sha=main.*`, async () => ({
        ok: true,
        status: 200,
        json: async () => [
          { sha: shaFix, commit: { message: "fix: a rider (#8)" } },
          { sha: shaFeat, commit: { message: "feat: the headline (#7)" } },
          { sha: shaT, commit: { message: "chore(release): v1.2.3 (#5)" } },
        ],
      })],
      [`GET /contents/package\\.json$`, contents(PACKAGE("1.2.3"))],
      [`GET /contents/CHANGELOG\\.md$`, contents("# Changelog\n\n## [1.2.3] - 2026-12-01\n")],
      [`GET /pulls\\?state=closed.*`, ok([{ number: 7, title: "feat: the headline", merged_at: "2026-12-12T00:00:00Z" }, { number: 8, title: "fix: a rider", merged_at: "2026-12-12T01:00:00Z" }])],
      [`GET /pulls\\?state=open.*`, ok(prAlreadyOpen ? [{ number: 21, html_url: "https://github.com/o/r/pull/21", title: "chore(release): v1.3.0" }] : [])],
      [`POST /git/blobs`, ok({ sha: sha("k") })],
      [`GET /git/commits/${shaM}`, ok({ tree_sha: sha("1") })],
      [`POST /git/trees`, ok({ sha: sha("2") })],
      [`POST /git/commits`, ok({ sha: sha("c") })],
      [`POST /git/refs`, ok({ ref: "refs/heads/release/v1.3.0" })],
      [`POST /pulls$`, ok({ number: 22, html_url: "https://github.com/o/r/pull/22" })],
    ],
    shas: { shaM, shaT },
  };
}

const tagsPage = (names) => async () => ({ ok: true, status: 200, json: async () => names });
const RUN = { repo: "o/r", title: "fix: a rider (#8)", tagPrefix: "v", branchPrefix: "release/", baseBranch: "main", date: "2026-12-13", token: "t" };

describe("runReleasePr (the orchestrator walk)", () => {
  it("plans v1.3.0 from a feat since the tag, publishes the branch, opens the PR", async () => {
    const { routes, shas } = happyRoutes();
    const { fetchImpl, record } = fakeApi(routes);
    const result = await runReleasePr({ ...RUN, fetchImpl });
    assert.deepEqual(
      { action: result.action, branch: result.branch, tag: result.tag, nextVersion: result.nextVersion, prNumber: result.prNumber },
      { action: "pr-created", branch: "release/v1.3.0", tag: "v1.3.0", nextVersion: "1.3.0", prNumber: 22 },
    );
    const create = record.find((entry) => entry.method === "POST" && entry.path === "/pulls");
    assert.equal(create.body.title, "chore(release): v1.3.0");
    assert.equal(create.body.head, "release/v1.3.0");
    assert.equal(create.body.base, "main");
    assert.match(create.body.body, /1\.3\.0/);
    assert.ok(create.body.body.includes("#7"), "the body names the merged PRs");
    const refRead = record.find((entry) => entry.path === "/git/ref/heads/main");
    assert.ok(refRead, "the base sha comes from the base branch ref");
    assert.equal(shas.shaM.length, 40);
  });

  it("is a structured skip when the head commit is itself a release commit", async () => {
    const { routes } = happyRoutes();
    const { fetchImpl, record } = fakeApi(routes);
    const result = await runReleasePr({ ...RUN, title: "chore(release): v1.3.0 (#9)", fetchImpl });
    assert.deepEqual(result, { action: "skip-release-commit" });
    assert.equal(record.filter((entry) => entry.method === "POST").length, 0, "a skip writes nothing");
  });

  it("is a structured skip when the range holds no commits (everything is tagged)", async () => {
    const shaM = sha("a");
    const shaT = sha("3");
    const { fetchImpl, record } = fakeApi([
      [`GET /git/ref/heads/main`, ok({ object: { sha: shaM } })],
      [`GET /git/ref/tags/v1\\.2\\.3$`, ok({ object: { sha: shaT } })],
      [`GET /commits/[0-9a-f]{40}$`, ok({ commit: { committer: { date: "2026-12-01T00:00:00Z" } } })],
      [`GET /tags.*`, tagsPage([{ name: "v1.2.3", commit: { sha: shaM } }])],
      [`GET /commits\\?sha=main.*`, ok([{ sha: shaM, commit: { message: "chore(release): v1.2.3 (#5)" } }])],
      [`GET /contents/package\\.json$`, contents(PACKAGE("1.2.3"))],
    ]);
    const result = await runReleasePr({ ...RUN, fetchImpl });
    assert.deepEqual(result, { action: "skip-no-commits" });
    assert.equal(record.filter((entry) => entry.method === "POST").length, 0);
  });

  it("walks the commit list only back to the previous tag's commit (the stop-at-tag check, not the short-page rule)", async () => {
    const { routes } = happyRoutes();
    // Replace the commits route with a FULL 100-entry page whose 50th entry
    // is the tagged commit: only the stop-at-tag check can end the walk
    // (the short-page rule never fires). The entries above the tag rank a
    // minor bump; everything at or below the tag must stay out of the
    // subjects or the plan would change.
    const shaT = sha("3");
    const hex = (ch, i) => ch.repeat(36) + String(i).padStart(4, "0");
    const tagged = { sha: shaT, commit: { message: "chore(release): v1.2.3 (#5)" } };
    const above = [
      { sha: hex("f", 0), commit: { message: "feat: the headline (#7)" } },
      ...Array.from({ length: 48 }, (_, i) => ({ sha: hex("c", i + 1), commit: { message: `docs: filler above ${i + 1} (#${1000 + i})` } })),
    ];
    const below = Array.from({ length: 50 }, (_, i) => ({ sha: hex("b", i), commit: { message: `chore: filler below ${i}` } }));
    const page = [...above, tagged, ...below];
    assert.equal(page.length, 100, "the fake must be a FULL page");
    const routesWithFullPage = routes.map(([pattern, answer]) => (pattern.startsWith("GET /commits\\?sha=main") ? [pattern, ok(page)] : [pattern, answer]));
    const { fetchImpl, record } = fakeApi(routesWithFullPage);
    const result = await runReleasePr({ ...RUN, fetchImpl });
    assert.equal(result.action, "pr-created");
    assert.equal(result.tag, "v1.3.0", "the minor bump from the feat above the tag survives the full-page walk");
    assert.equal(record.filter((entry) => entry.path.startsWith("/commits") && entry.path.includes("page=2")).length, 0, "the walk must end at the tagged commit, never walk past it");
  });

  it("answers pr-exists without creating a second PR", async () => {
    const { routes } = happyRoutes({ prAlreadyOpen: true });
    const { fetchImpl, record } = fakeApi(routes);
    const result = await runReleasePr({ ...RUN, fetchImpl });
    assert.equal(result.action, "pr-exists");
    assert.equal(result.prNumber, 21);
    assert.equal(record.filter((entry) => entry.method === "POST" && entry.path === "/pulls").length, 0, "no second PR");
  });

  it("handles the first release (no previous tag): the range runs to the cap walk and the notes list every merged PR", async () => {
    const shaM = sha("a");
    const shaFeat = sha("f");
    const { fetchImpl, record } = fakeApi([
      [`GET /git/ref/heads/main`, ok({ object: { sha: shaM } })],
      [`GET /git/ref/heads/release/v0\\.1\\.0$`, notFound],
      [`GET /tags.*`, tagsPage([])],
      [`GET /commits\\?sha=main.*`, ok([{ sha: shaFeat, commit: { message: "feat: the headline (#1)" } }])],
      [`GET /contents/package\\.json$`, contents(PACKAGE("0.0.0"))],
      [`GET /contents/CHANGELOG\\.md$`, notFound],
      [`GET /pulls\\?state=open.*`, ok([])],
      [`GET /pulls\\?state=closed.*`, ok([{ number: 1, title: "feat: the headline", merged_at: "2026-12-12T00:00:00Z" }])],
      [`POST /git/blobs`, ok({ sha: sha("k") })],
      [`GET /git/commits/${shaM}`, ok({ tree_sha: sha("1") })],
      [`POST /git/trees`, ok({ sha: sha("2") })],
      [`POST /git/commits`, ok({ sha: sha("c") })],
      [`POST /git/refs`, ok({ ref: "refs/heads/release/v0.1.0" })],
      [`POST /pulls$`, ok({ number: 2, html_url: "https://github.com/o/r/pull/2" })],
    ]);
    const result = await runReleasePr({ ...RUN, fetchImpl });
    assert.deepEqual({ action: result.action, tag: result.tag }, { action: "pr-created", tag: "v0.1.0" });
    const blobs = record.filter((entry) => entry.method === "POST" && entry.path === "/git/blobs");
    assert.equal(blobs.length, 2, "package.json and CHANGELOG.md (seeded)");
    const pull = record.find((entry) => entry.method === "GET" && entry.path.startsWith("/pulls?state=closed"));
    assert.ok(pull, "the merged-PR listing ran for the notes");
  });

  it("refuses a missing package.json on the base, typed", async () => {
    const shaM = sha("a");
    const shaT = sha("3");
    const { fetchImpl } = fakeApi([
      [`GET /git/ref/heads/main`, ok({ object: { sha: shaM } })],
      [`GET /git/ref/tags/v1\\.2\\.3$`, ok({ object: { sha: shaT } })],
      [`GET /commits/[0-9a-f]{40}$`, ok({ commit: { committer: { date: "2026-12-01T00:00:00Z" } } })],
      [`GET /tags.*`, tagsPage([{ name: "v1.2.3", commit: { sha: shaT } }])],
      [`GET /commits.*`, ok([{ sha: sha("b"), commit: { message: "fix: x (#2)" } }])],
      [`GET /contents/package\\.json$`, notFound],
    ]);
    await assert.rejects(() => runReleasePr({ ...RUN, fetchImpl }), /release-pr version-file: /);
  });

  it("refuses an api failure in the walk, typed", async () => {
    const { fetchImpl } = fakeApi([[`GET /git/ref/heads/main`, async () => ({ ok: false, status: 502, json: async () => ({ message: "bad gateway" }) })]]);
    await assert.rejects(() => runReleasePr({ ...RUN, fetchImpl }), /release-pr api:.*502/);
  });
});

// The CLI face (the release workflow's release-PR step): exit codes, the
// typed token preflight, the input-component refusal, and one happy-path
// walk through the fake API. These pin what the module-level tests cannot:
// runCli's own wiring (the token binding, the argv dispatch).
describe("the release-pr CLI (runCli)", () => {
  it("refuses an empty token with the typed preflight, before any call fires", async () => {
    const { runCli } = await import("../scripts/release/release-pr.mjs");
    let called = false;
    const result = await runCli(["--repo", "o/r", "--title", "feat: ok", "--tag-prefix", "v", "--date", "2026-12-13"], {
      token: "",
      fetchImpl: async () => { called = true; throw new Error("no call may fire behind the preflight"); },
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^release-pr token: /);
    assert.match(result.stderr, /remediation=export RELEASE_KIT_TOKEN/);
    assert.equal(called, false, "the preflight must fire before any fetch");
  });

  it("refuses missing arguments with the input component, exit 1", async () => {
    const { runCli } = await import("../scripts/release/release-pr.mjs");
    const result = await runCli(["--repo", "o/r", "--tag-prefix", "v"], { token: "t", fetchImpl: async () => { throw new Error("no call"); } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^release-pr input: /);
    assert.match(result.stderr, /remediation=pass --repo OWNER\/REPO --title/);
  });

  it("walks the happy path end to end and prints one result line", async () => {
    const { runCli } = await import("../scripts/release/release-pr.mjs");
    const { routes } = happyRoutes();
    const { fetchImpl, record } = fakeApi(routes);
    const result = await runCli(
      ["--repo", "o/r", "--title", "fix: a rider (#8)", "--tag-prefix", "v", "--branch-prefix", "release/", "--base-branch", "main", "--date", "2026-12-13"],
      { token: "t", fetchImpl },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /release-pr: pr-created v1\.3\.0 on release\/v1\.3\.0 \(PR #22\)/);
    assert.equal(result.result.tag, "v1.3.0");
    assert.equal(record.filter((entry) => entry.method === "POST" && entry.path === "/pulls").length, 1);
  });

  it("surfaces the signed-commit verification gate as the exact typed line through the CLI (exit 1, no branch ref)", async () => {
    const { runCli } = await import("../scripts/release/release-pr.mjs");
    // The opt-in flag rides the environment; the key is minted at runtime.
    const keyDir = makeTempDir("release-pr-signing-cli");
    execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-C", "test", "-f", join(keyDir, "signing-key")]);
    const privateKey = readFileSync(join(keyDir, "signing-key"), "utf8");
    const ambient = { ...process.env };
    const restoreEnv = () => {
      for (const name of ["RELEASE_COMMIT_SIGNING", "RELEASE_SSH_SIGNING_KEY", "RELEASE_SIGNING_NAME", "RELEASE_SIGNING_EMAIL"]) {
        if (ambient[name] === undefined) delete process.env[name];
        else process.env[name] = ambient[name];
      }
    };
    try {
      process.env.RELEASE_COMMIT_SIGNING = "1";
      process.env.RELEASE_SSH_SIGNING_KEY = privateKey;
      process.env.RELEASE_SIGNING_NAME = "release-kit bot";
      process.env.RELEASE_SIGNING_EMAIL = "release-bot@release-kit.invalid";
      const { routes } = happyRoutes();
      // The commit POST answers an unverified verdict: the gate must refuse
      // before the branch ref route can fire.
      const gated = [["POST /git/commits$", ok({ sha: sha("c"), verification: { verified: false, reason: "unsigned" } })], ...routes];
      const { fetchImpl, record } = fakeApi(gated);
      const result = await runCli(
        ["--repo", "o/r", "--title", "fix: a rider (#8)", "--tag-prefix", "v", "--branch-prefix", "release/", "--base-branch", "main", "--date", "2026-12-13"],
        { token: "t", fetchImpl },
      );
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^release-branch signature: GitHub does not verify the signed release commit \(reason="unsigned"\)/);
      assert.equal(record.filter((entry) => entry.method === "POST" && (entry.path === "/git/refs" || entry.path === "/git/refs/heads/release/v1.3.0")).length, 0, "no branch ref may point at the unverified commit");
    } finally {
      restoreEnv();
    }
  });
});
