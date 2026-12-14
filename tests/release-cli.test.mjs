// The CLI faces of the release scripts: exit codes, stdout shapes and typed
// stderr lines, driven through spawnSync (no network; the tag executor's
// --execute path is exercised at module level with the injected fetch, never
// against api.github.com).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, describe, it } from "node:test";

import { join } from "node:path";

import { REPO_ROOT, cleanupScratch, makeTempDir, writeRepoFile } from "./helpers/fixtures.mjs";

after(cleanupScratch);

const run = (script, args) => {
  const env = { ...process.env };
  delete env.RELEASE_KIT_TOKEN;
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env });
};

const PLAN = "scripts/release/conventional-commit.mjs";
const NOTES = "scripts/release/release-notes.mjs";
const TAG = "scripts/release/tag-release.mjs";

describe("the release-plan CLI (conventional-commit.mjs)", () => {
  it("prints the plan as one JSON line", () => {
    const result = run(PLAN, ["--title", "feat: add export command", "--current-version", "1.2.3", "--tag-prefix", "v"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { type: "feat", scope: null, breaking: false, bump: "minor", currentVersion: "1.2.3", nextVersion: "1.3.0", tag: "v1.3.0" });
    assert.equal(result.stderr, "");
  });

  it("refuses an invalid title typed, exit 1, nothing on stdout", () => {
    const result = run(PLAN, ["--title", "not conventional", "--current-version", "1.2.3", "--tag-prefix", "v"]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^release-plan title: /);
  });
});

describe("the release-notes CLI (release-notes.mjs)", () => {
  it("prints the block for a PR-list file, exactly once (the CLI must not execute twice)", () => {
    const dir = makeTempDir("release-notes-cli");
    const file = join(dir, "prs.json");
    writeRepoFile(dir, "prs.json", JSON.stringify([{ number: 7, title: "feat: add export command" }]));
    const result = run(NOTES, ["--version", "1.3.0", "--date", "2026-12-12", "--prs-file", file]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /## \[1\.3\.0\] - 2026-12-12/);
    assert.match(result.stdout, /- add export command \(#7\)/);
    assert.equal((result.stdout.match(/## \[1\.3\.0\] - 2026-12-12/g) ?? []).length, 1, "one run, one block - a duplicated isMain bootstrap would print the block twice");
  });

  it("prepends into a changelog file, exactly once (a duplicated run would prepend the block twice)", () => {
    const dir = makeTempDir("release-notes-cli-changelog");
    const prs = join(dir, "prs.json");
    writeRepoFile(dir, "prs.json", JSON.stringify([{ number: 7, title: "feat: add export command" }]));
    const changelog = join(dir, "CHANGELOG.md");
    writeRepoFile(dir, "CHANGELOG.md", "# Changelog\n");
    const result = run(NOTES, ["--version", "1.3.0", "--date", "2026-12-12", "--prs-file", prs, "--changelog", changelog]);
    assert.equal(result.status, 0, result.stderr);
    const written = readFileSync(changelog, "utf8");
    assert.ok(written.includes("## [1.3.0] - 2026-12-12"), written);
    assert.equal((written.match(/## \[1\.3\.0\] - 2026-12-12/g) ?? []).length, 1, "one run, one prepended block");
    assert.equal((written.match(/# Changelog/g) ?? []).length, 1, "the house H1 stays singular");
  });

  it("refuses a missing date typed, exit 1", () => {
    const dir = makeTempDir("release-notes-cli-bad");
    const file = join(dir, "prs.json");
    writeRepoFile(dir, "prs.json", "[]");
    const result = run(NOTES, ["--version", "1.3.0", "--prs-file", file]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^release-notes date: /);
  });
});

describe("the verdict-gate CLI (actions/verdict-gate/verdict-gate.mjs - the entry point the composite action runs)", () => {
  const runGate = (envOverrides = {}) => {
    const env = { ...process.env, GITHUB_TOKEN: "", ...envOverrides };
    return spawnSync(process.execPath, [join(REPO_ROOT, "actions", "verdict-gate", "verdict-gate.mjs")], { encoding: "utf8", env });
  };

  it("refuses typed, exit 1, nothing on stdout when VG_MARKER is empty (the isMain wiring is live: the script runs, the gate is reachable, the refusal is the documented shape)", () => {
    const result = runGate({ VG_REPO: "o/r", VG_PR_NUMBER: "7", VG_MARKER: "", VG_WRITER: "w", VG_REQUIRED_CHECKS: "test", VG_TOKEN: "t" });
    assert.equal(result.status, 1, `the empty marker must exit 1; stderr: ${result.stderr}`);
    assert.equal(result.stdout, "", "a refusal prints nothing on stdout");
    assert.match(result.stderr, /^verdict-gate inputs: /);
    assert.match(result.stderr, /; remediation=/);
  });

  it("refuses typed, exit 1 when the required-check list is empty after parsing (a gate without required checks would pass on green CI alone)", () => {
    const result = runGate({ VG_REPO: "o/r", VG_PR_NUMBER: "7", VG_MARKER: "m", VG_WRITER: "w", VG_REQUIRED_CHECKS: " ,", VG_TOKEN: "t" });
    assert.equal(result.status, 1, `stderr: ${result.stderr}`);
    assert.equal(result.stdout, "", "a refusal prints nothing on stdout");
    assert.match(result.stderr, /^verdict-gate required-checks: /);
  });

  it("refuses typed, exit 1 when no token is configured (the empty value is refused before any fetch, never sent anywhere)", () => {
    const result = runGate({ VG_REPO: "o/r", VG_PR_NUMBER: "7", VG_MARKER: "m", VG_WRITER: "w", VG_REQUIRED_CHECKS: "test", VG_TOKEN: "", GITHUB_TOKEN: "" });
    assert.equal(result.status, 1, `stderr: ${result.stderr}`);
    assert.equal(result.stdout, "", "a refusal prints nothing on stdout");
    assert.match(result.stderr, /^verdict-gate inputs: /);
    assert.match(result.stderr, /token/);
  });
});

describe("the tag-release CLI (tag-release.mjs)", () => {
  it("dry-run validates the shape without touching the network", () => {
    const result = run(TAG, ["--repo", "o/r", "--tag", "v1.3.0", "--sha", "a".repeat(40)]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /dry run/);
  });

  it("refuses a bad tag shape typed, exit 1, in dry-run and in --execute (nothing may fire on an invalid shape)", () => {
    for (const withExecute of [false, true]) {
      const args = ["--repo", "o/r", "--tag", "v01.2.3", "--sha", "a".repeat(40)];
      if (withExecute) args.push("--execute");
      const result = run(TAG, args);
      assert.equal(result.status, 1, withExecute);
      assert.match(result.stderr, /^tag-release tag-parse: /);
    }
  });

  it("refuses --execute without a token typed, exit 1 (a valid shape, so this row proves the token check and nothing else fires)", () => {
    const result = run(TAG, ["--repo", "o/r", "--tag", "v1.3.0", "--sha", "a".repeat(40), "--execute"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^tag-release /);
  });
});
