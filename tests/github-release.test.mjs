// Behavior of scripts/release/github-release.mjs: the GitHub-release creator
// behind an immutable tag - a release is created once per tag (an existing
// release for the tag is the idempotent noop of a partial-publish re-run),
// with typed refusals on a bad tag or an API failure. The fetch
// implementation is an injected seam; no test reaches the network.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createGithubRelease, GithubReleaseError } from "../scripts/release/github-release.mjs";

const ok = (body) => async () => ({ ok: true, status: 200, json: async () => body });
const notFound = () => ({ ok: false, status: 404, json: async () => ({ message: "Not Found" }) });

const RUN = { repo: "o/r", tag: "v1.3.0", body: "## [1.3.0] - 2026-12-13\n\n### Added\n\n- the headline (#7)", token: "t" };

describe("createGithubRelease (through an injected fetch)", () => {
  it("creates the release for the tag and asserts the payload", async () => {
    const seen = [];
    const fetchImpl = async (url, options = {}) => {
      seen.push({ path: String(url).replace(/^https:\/\/api\.github\.com\/repos\/o\/r/, ""), method: options.method ?? "GET", body: options.body === undefined ? undefined : JSON.parse(options.body) });
      if (seen.length === 1) return notFound();
      return ok({ html_url: "https://github.com/o/r/releases/tag/v1.3.0", tag_name: "v1.3.0" })();
    };
    const result = await createGithubRelease({ ...RUN, fetchImpl });
    assert.deepEqual(result, { action: "created", url: "https://github.com/o/r/releases/tag/v1.3.0" });
    assert.equal(seen[0].path, "/releases/tags/v1.3.0");
    assert.equal(seen[1].path, "/releases");
    assert.deepEqual(seen[1].body, { tag_name: "v1.3.0", name: "v1.3.0", body: RUN.body });
  });

  it("is a noop when the release already exists (the partial-publish re-run)", async () => {
    const seen = [];
    const fetchImpl = async (url, options = {}) => {
      seen.push(options.method ?? "GET");
      return ok({ html_url: "https://github.com/o/r/releases/tag/v1.3.0", tag_name: "v1.3.0" })();
    };
    const result = await createGithubRelease({ ...RUN, fetchImpl });
    assert.deepEqual(result, { action: "exists", url: "https://github.com/o/r/releases/tag/v1.3.0" });
    assert.deepEqual(seen, ["GET"], "no create call may fire behind the noop");
  });

  it("refuses a tag outside the release-tag grammar, typed", async () => {
    for (const tag of ["1.3.0", "v01.3.0", "v1.3", "v1.3.0-rc1"]) {
      await assert.rejects(
        () => createGithubRelease({ ...RUN, tag, fetchImpl: async () => { throw new Error("no call"); } }),
        (error) => {
          assert.ok(error instanceof GithubReleaseError);
          assert.match(error.message, /^github-release tag-parse: /);
          return true;
        },
        tag,
      );
    }
  });

  it("refuses an api failure or a non-ok status, typed", async () => {
    await assert.rejects(() => createGithubRelease({ ...RUN, fetchImpl: async () => { throw new Error("boom"); } }), /github-release api: /);
    const fetchImpl = async () => ({ ok: false, status: 422, json: async () => ({ message: "Validation Failed" }) });
    await assert.rejects(() => createGithubRelease({ ...RUN, fetchImpl }), /github-release api:.*422/);
  });

  it("refuses an empty notes body, typed (a release without notes is a caller bug)", async () => {
    await assert.rejects(() => createGithubRelease({ ...RUN, body: "   ", fetchImpl: async () => { throw new Error("no call"); } }), /github-release body: /);
  });
});

describe("the github-release CLI", () => {
  it("writes GITHUB_OUTPUT release-url and prints one result line", async () => {
    const { mkdtempSync, rmSync, readFileSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "github-release-cli-"));
    try {
      const notes = join(dir, "notes.md");
      const output = join(dir, "output.txt");
      writeFileSync(notes, "## [1.3.0] - 2026-12-13\n");
      const { runCli } = await import("../scripts/release/github-release.mjs");
      const seen = [];
      // The CLI uses global fetch; point it at the injected seam through the
      // exported option instead - the runCli signature takes fetchImpl.
      const result = await runCli(["--repo", "o/r", "--tag", "v1.3.0", "--notes-file", notes, "--output", output], {
        token: "t",
        fetchImpl: async (url, options = {}) => {
          seen.push(options.method ?? "GET");
          if (seen.length === 1) return notFound();
          return ok({ html_url: "https://github.com/o/r/releases/tag/v1.3.0" })();
        },
      });
      assert.equal(result.code, 0);
      assert.match(readFileSync(output, "utf8"), /^release-url=https:\/\/github\.com\/o\/r\/releases\/tag\/v1\.3\.0$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a missing notes file with exit 1 and a typed line", async () => {
    const { runCli } = await import("../scripts/release/github-release.mjs");
    const result = await runCli(["--repo", "o/r", "--tag", "v1.3.0", "--notes-file", "/nonexistent/notes.md"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /github-release /);
  });

  it("refuses an empty RELEASE_KIT_TOKEN with the typed token preflight (no call may fire)", async () => {
    const { runCli } = await import("../scripts/release/github-release.mjs");
    const result = await runCli(["--repo", "o/r", "--tag", "v1.3.0", "--notes-file", "/nonexistent/notes.md"], { token: "" });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^github-release token: /);
    assert.match(result.stderr, /remediation=export RELEASE_KIT_TOKEN/);
  });
});
