// Behavior of scripts/check-license.mjs: it must pass on a compliant tree and
// fail with a specific message for each violation.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "scripts", "check-license.mjs");
const created = [];

after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function runIn(files) {
  const dir = mkdtempSync(path.join(tmpdir(), "check-license-"));
  created.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
  return spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8" });
}

const apache = "                                 Apache License\n Version 2.0\n";
const pkg = (license) => JSON.stringify({ name: "x", license });

describe("check-license", () => {
  it("passes on a compliant tree", () => {
    const result = runIn({ LICENSE: apache, NOTICE: "notice\n", "package.json": pkg("Apache-2.0") });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /license check: OK/);
  });

  const failures = [
    {
      name: "missing LICENSE",
      files: { NOTICE: "n\n", "package.json": pkg("Apache-2.0") },
      message: /LICENSE file is missing/,
    },
    {
      name: "LICENSE that is not Apache",
      files: { LICENSE: "MIT License\n", NOTICE: "n\n", "package.json": pkg("Apache-2.0") },
      message: /does not contain the Apache License text/,
    },
    {
      name: "missing NOTICE",
      files: { LICENSE: apache, "package.json": pkg("Apache-2.0") },
      message: /NOTICE file is missing/,
    },
    {
      name: "wrong package.json license",
      files: { LICENSE: apache, NOTICE: "n\n", "package.json": pkg("MIT") },
      message: /must be exactly "Apache-2.0" \(found: "MIT"\)/,
    },
    {
      name: "unreadable package.json",
      files: { LICENSE: apache, NOTICE: "n\n", "package.json": "{not json" },
      message: /package\.json is not readable JSON/,
    },
  ];

  for (const { name, files, message } of failures) {
    it(`fails on ${name}`, () => {
      const result = runIn(files);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /license check FAILED/);
      assert.match(result.stderr, message);
    });
  }

  it("passes on the real repository", () => {
    const result = spawnSync(process.execPath, [script], { cwd: repoRoot, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  });
});
