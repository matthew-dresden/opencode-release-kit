// Exit-code and output contract of scripts/check-workflows.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import { EXPECTED_PRIVILEGED_TRIGGERS, REPO_ROOT, cleanupScratch, makeTempDir, scratchRepo, workflow, writeRepoFile } from "./helpers/fixtures.mjs";

const script = path.join(REPO_ROOT, "scripts", "check-workflows.mjs");

after(cleanupScratch);

const run = (root, cwd = REPO_ROOT) =>
  spawnSync(process.execPath, root ? [script, root] : [script], { cwd, encoding: "utf8" });

describe("check-workflows CLI", () => {
  it("defaults to the repository containing the script, whatever the cwd", () => {
    const result = run(undefined, makeTempDir("empty-cwd"));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `workflow policy: OK (${REPO_ROOT})\n`);
    assert.equal(result.stderr, "");
  });

  it("exits 0 on a compliant copy given as an argument and names that root", () => {
    const dir = scratchRepo();
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `workflow policy: OK (${path.resolve(dir)})\n`);
  });

  it("resolves a relative root argument", () => {
    const dir = scratchRepo();
    const parent = realpathSync(path.dirname(dir));
    const result = run(path.basename(dir), parent);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `workflow policy: OK (${path.join(parent, path.basename(dir))})\n`);
  });

  it("exits 1 and names the file and rule for an unpinned action", () => {
    const dir = scratchRepo();
    const file = path.join(dir, ".github", "workflows", "ci.yml");
    const before = readFileSync(file, "utf8");
    const after_ = before.replace(/(actions\/checkout)@[0-9a-f]{40} # v\d+(\.\d+)*/, "$1@v7");
    assert.notEqual(after_, before, "the replacement must change the workflow");
    writeFileSync(file, after_);
    const result = run(dir);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /^workflow policy FAILED with \d+ violation\(s\):\n/);
    assert.match(result.stderr, /^  - ci\.yml: \[unpinned-action\] /m);
    assert.equal(result.stdout, "");
  });

  for (const trigger of EXPECTED_PRIVILEGED_TRIGGERS) {
    const on = trigger === "workflow_run" ? "on:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]" : `on:\n  ${trigger}:`;
    it(`exits 1 with the privileged-trigger rule for a ${trigger} workflow`, () => {
      const dir = scratchRepo();
      writeRepoFile(dir, ".github/workflows/privileged.yml", workflow({ on }));
      const result = run(dir);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /^workflow policy FAILED with 1 violation\(s\):\n/);
      assert.match(result.stderr, new RegExp(`^  - privileged\\.yml: \\[privileged-trigger\\] .*"${trigger}"`, "m"));
      assert.equal(result.stdout, "");
    });
  }

  it("counts and prints every violation, one line each", () => {
    const dir = scratchRepo();
    rmSync(path.join(dir, ".github", "workflows", "codeql.yml"));
    rmSync(path.join(dir, "SECURITY.md"));
    const result = run(dir);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /^workflow policy FAILED with 2 violation\(s\):\n/);
    assert.match(result.stderr, /^  - \.github\/workflows\/codeql\.yml: \[required-workflow\] required workflow codeql\.yml is missing$/m);
    assert.match(result.stderr, /^  - SECURITY\.md: \[governance-file\] required file SECURITY\.md is missing$/m);
    assert.equal(result.stderr.trim().split("\n").length, 3);
  });

  it("exits non-zero with a clear error when the workflows directory is missing", () => {
    const result = run(makeTempDir("no-workflows"));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /workflows directory is missing/);
    assert.equal(result.stdout, "");
  });
});
