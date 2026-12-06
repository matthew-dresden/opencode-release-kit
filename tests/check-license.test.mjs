// Behavior of scripts/check-license.mjs: it passes on a compliant tree and
// fails with a specific message for each violation, listing every violation.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { after, describe, it } from "node:test";

import { REPO_ROOT, cleanupScratch, makeTempDir, writeRepoFile } from "./helpers/fixtures.mjs";

const script = path.join(REPO_ROOT, "scripts", "check-license.mjs");

after(cleanupScratch);

function runIn(files) {
  const dir = makeTempDir("check-license");
  for (const [name, content] of Object.entries(files)) writeRepoFile(dir, name, content);
  return spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8" });
}

const apache = "                                 Apache License\n Version 2.0\n";
const pkg = (license) => JSON.stringify({ name: "x", license });
const compliant = { LICENSE: apache, NOTICE: "notice\n", "package.json": pkg("Apache-2.0") };

describe("check-license", () => {
  it("passes on a compliant tree", () => {
    const result = runIn(compliant);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "license check: OK (Apache-2.0 LICENSE + NOTICE + package.json field)\n");
    assert.equal(result.stderr, "");
  });

  it("passes on the real repository", () => {
    const result = spawnSync(process.execPath, [script], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  });

  const failures = [
    ["a missing LICENSE", { NOTICE: "n\n", "package.json": pkg("Apache-2.0") }, /LICENSE file is missing/],
    ["a LICENSE that is not Apache", { ...compliant, LICENSE: "MIT License\n" }, /LICENSE exists but does not contain the Apache License text/],
    ["a LICENSE that only mentions Apache", { ...compliant, LICENSE: "Apache\n" }, /does not contain the Apache License text/],
    ["a LICENSE that is empty", { ...compliant, LICENSE: "" }, /does not contain the Apache License text/],
    ["a missing NOTICE", { LICENSE: apache, "package.json": pkg("Apache-2.0") }, /NOTICE file is missing/],
    ["an unreadable package.json", { ...compliant, "package.json": "{not json" }, /package\.json is not readable JSON/],
    ["a missing package.json", { LICENSE: apache, NOTICE: "n\n" }, /package\.json is not readable JSON/],
  ];
  for (const [name, files, message] of failures) {
    it(`fails on ${name}`, () => {
      const result = runIn(files);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /^license check FAILED with 1 violation\(s\):\n/);
      assert.match(result.stderr, message);
      assert.equal(result.stdout, "");
    });
  }

  const licenseField = [
    ["Apache-1.1", "Apache-1.1"],
    ["apache-2.0 (case)", "apache-2.0"],
    ["Apache-2.0 OR MIT", "Apache-2.0 OR MIT"],
    ["MIT", "MIT"],
    ["an array", ["Apache-2.0"]],
    ["an object", { type: "Apache-2.0" }],
    ["null", null],
    ["an empty string", ""],
  ];
  for (const [name, value] of licenseField) {
    it(`fails on package.json license ${name}`, () => {
      const result = runIn({ ...compliant, "package.json": pkg(value) });
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /with 1 violation\(s\)/);
      assert.ok(result.stderr.includes(`package.json "license" must be exactly "Apache-2.0" (found: ${JSON.stringify(value)})`), result.stderr);
    });
  }

  it("fails when the license field is absent, saying so", () => {
    const result = runIn({ ...compliant, "package.json": JSON.stringify({ name: "x" }) });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\(found: undefined\)/);
  });

  it("lists every violation and counts them", () => {
    const result = runIn({ LICENSE: "MIT\n", "package.json": pkg("MIT") });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^license check FAILED with 3 violation\(s\):\n/);
    assert.match(result.stderr, /  - LICENSE exists but does not contain the Apache License text/);
    assert.match(result.stderr, /  - NOTICE file is missing/);
    assert.match(result.stderr, /  - package\.json "license" must be exactly "Apache-2\.0"/);
  });

  it("lists every violation when everything is missing", () => {
    const result = runIn({});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /with 3 violation\(s\)/);
    assert.match(result.stderr, /LICENSE file is missing/);
    assert.match(result.stderr, /NOTICE file is missing/);
    assert.match(result.stderr, /package\.json is not readable JSON/);
  });
});
