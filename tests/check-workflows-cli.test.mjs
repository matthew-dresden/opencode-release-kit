// Exit-code contract of scripts/check-workflows.mjs: 0 on a compliant
// repository, 1 with one line per violation otherwise.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { GOVERNANCE_FILES } from "../scripts/workflow-policy.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "scripts", "check-workflows.mjs");
const created = [];

after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function scratchCopy() {
  const dir = mkdtempSync(path.join(tmpdir(), "check-workflows-"));
  created.push(dir);
  cpSync(path.join(repoRoot, ".github", "workflows"), path.join(dir, ".github", "workflows"), { recursive: true });
  for (const file of GOVERNANCE_FILES) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    cpSync(path.join(repoRoot, file), path.join(dir, file));
  }
  return dir;
}

const run = (root) => spawnSync(process.execPath, root ? [script, root] : [script], { encoding: "utf8" });

describe("check-workflows CLI", () => {
  it("exits 0 on the real repository (default root)", () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /workflow policy: OK/);
  });

  it("exits 0 on a compliant copy given as an argument", () => {
    const result = run(scratchCopy());
    assert.equal(result.status, 0, result.stderr);
  });

  it("exits 1 and names the rule and file for an unpinned action", () => {
    const dir = scratchCopy();
    const file = path.join(dir, ".github", "workflows", "ci.yml");
    writeFileSync(file, readFileSync(file, "utf8").replace(/actions\/checkout@[0-9a-f]{40} # v7\.0\.1/, "actions/checkout@v7"));
    const result = run(dir);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /workflow policy FAILED/);
    assert.match(result.stderr, /ci\.yml: \[unpinned-action\]/);
  });

  it("exits non-zero with a clear error when the workflows directory is missing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "check-workflows-empty-"));
    created.push(dir);
    const result = run(dir);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /workflows directory is missing/);
  });
});
