// Behavior of the python ci/ modules the CI workflow runs: conventional-commit
// PR-title validation and version immutability. Python 3 stdlib only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const created = [];

after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function python(args, cwd = repoRoot) {
  const env = { ...process.env, PYTHONPATH: repoRoot, PYTHONDONTWRITEBYTECODE: "1" };
  return spawnSync("python3", args, { cwd, env, encoding: "utf8" });
}

describe("ci.validate_pr_title", () => {
  const valid = [
    ["feat: add export command", { type: "feat", scope: null, breaking: false, bump: "minor" }],
    ["fix(parser): handle empty input", { type: "fix", scope: "parser", breaking: false, bump: "patch" }],
    ["chore: bring the release-kit repo to the sibling max standards", { type: "chore", scope: null, breaking: false, bump: "patch" }],
    ["feat!: drop node 18", { type: "feat", scope: null, breaking: true, bump: "major" }],
    ["ci(deps)!: rewrite pins", { type: "ci", scope: "deps", breaking: true, bump: "major" }],
  ];

  for (const [title, expected] of valid) {
    it(`accepts "${title}"`, () => {
      const result = python(["-m", "ci.validate_pr_title", "--title", title]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(
        Object.fromEntries(Object.keys(expected).map((key) => [key, JSON.parse(result.stdout)[key]])),
        expected,
      );
    });
  }

  const invalid = ["add export command", "Feat: capitalised type", "feat:no space", "feature: unknown type", "", "feat: "];

  for (const title of invalid) {
    it(`rejects ${JSON.stringify(title)} with a non-zero exit`, () => {
      const result = python(["-m", "ci.validate_pr_title", "--title", title]);
      assert.equal(result.status, 1, result.stdout);
      assert.equal(JSON.parse(result.stdout).valid, false);
      assert.notEqual(result.stderr.trim(), "");
    });
  }
});

describe("ci.check_version_immutability", () => {
  function gitRepo() {
    const dir = mkdtempSync(path.join(tmpdir(), "version-immutability-"));
    created.push(dir);
    const git = (...args) => {
      const result = spawnSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.invalid",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.invalid",
        },
      });
      assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    };
    git("init", "--quiet", "-b", "main");
    writeFileSync(path.join(dir, "package.json"), '{\n  "name": "x",\n  "version": "1.0.0"\n}\n');
    git("add", ".");
    git("commit", "--quiet", "-m", "init");
    git("branch", "base");
    return { dir, git };
  }

  function check(dir) {
    return python(["-m", "ci.check_version_immutability", "--base-ref", "base"], dir);
  }

  it("passes when the version is untouched", () => {
    const { dir, git } = gitRepo();
    writeFileSync(path.join(dir, "package.json"), '{\n  "name": "y",\n  "version": "1.0.0"\n}\n');
    git("commit", "--quiet", "-am", "rename");
    const result = check(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no manual version edits/);
  });

  it("fails when the version line is edited", () => {
    const { dir, git } = gitRepo();
    writeFileSync(path.join(dir, "package.json"), '{\n  "name": "x",\n  "version": "1.0.1"\n}\n');
    git("commit", "--quiet", "-am", "bump");
    const result = check(dir);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Version fields are managed by the release pipeline/);
  });

  it("fails when the base ref does not exist", () => {
    const { dir } = gitRepo();
    const result = python(["-m", "ci.check_version_immutability", "--base-ref", "no-such-ref"], dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Failed to diff against no-such-ref/);
  });
});
