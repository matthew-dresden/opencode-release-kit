// Behavior of the python ci/ modules the CI workflow runs: conventional-commit
// PR-title validation (ci/validate_pr_title.py over ci/constants.py) and
// version immutability (ci/check_version_immutability.py). Python 3 stdlib only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const created = [];

after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function python(args, cwd = repoRoot) {
  // COLUMNS keeps argparse from wrapping --help text.
  const env = { ...process.env, PYTHONPATH: repoRoot, PYTHONDONTWRITEBYTECODE: "1", COLUMNS: "300" };
  return spawnSync("python3", args, { cwd, env, encoding: "utf8" });
}

function validate(title) {
  return python(["-m", "ci.validate_pr_title", "--title", title]);
}

describe("ci modules are import-safe and self-describing", () => {
  it("importing the modules runs nothing (the CLI only runs as __main__)", () => {
    const result = python(["-c", "import ci.validate_pr_title, ci.check_version_immutability"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  });

  it("validate_pr_title --help describes the tool and its argument", () => {
    const result = python(["-m", "ci.validate_pr_title", "--help"]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes("Validate a PR title or commit message against conventional commit format."), result.stdout);
    assert.ok(result.stdout.includes("The PR title or commit message to validate."), result.stdout);
  });

  it("check_version_immutability --help describes the tool and its argument", () => {
    const result = python(["-m", "ci.check_version_immutability", "--help"]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes("Reject manual edits to version fields managed by the release pipeline"), result.stdout);
    assert.ok(result.stdout.includes("Git ref to compare against (e.g. 'origin/main')"), result.stdout);
  });
});

describe("ci.validate_pr_title: accepted types and their bump", () => {
  const types = [
    ["feat", "minor"],
    ["perf", "minor"],
    ["build", "minor"],
    ["ci", "minor"],
    ["revert", "minor"],
    ["release", "minor"],
    ["meta", "minor"],
    ["module", "minor"],
    ["fix", "patch"],
    ["chore", "patch"],
    ["docs", "patch"],
    ["style", "patch"],
    ["refactor", "patch"],
    ["test", "patch"],
  ];

  for (const [type, bump] of types) {
    it(`${type}: -> ${bump}`, () => {
      const result = validate(`${type}: do the thing`);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        valid: true,
        type,
        scope: null,
        breaking: false,
        description: "do the thing",
        bump,
      });
      assert.equal(result.stderr, "");
    });

    it(`${type}!: -> major`, () => {
      const result = validate(`${type}!: do the thing`);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        valid: true,
        type,
        scope: null,
        breaking: true,
        description: "do the thing",
        bump: "major",
      });
    });
  }

});

describe("ci.validate_pr_title: scope", () => {
  const scopes = [
    ["a", "a"],
    ["a1", "a1"],
    ["a/b", "a/b"],
    ["a_b", "a_b"],
    ["a-b", "a-b"],
    ["UPPER", "UPPER"],
    ["Mixed-Case_9/x", "Mixed-Case_9/x"],
    ["deps", "deps"],
  ];
  for (const [scope, expected] of scopes) {
    it(`accepts scope (${scope})`, () => {
      const result = validate(`fix(${scope}): handle it`);
      assert.equal(result.status, 0, result.stderr);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.scope, expected);
      assert.equal(parsed.type, "fix");
      assert.equal(parsed.description, "handle it");
      assert.equal(parsed.breaking, false);
    });
  }

  it("accepts a scope together with the breaking marker", () => {
    const result = validate("ci(deps)!: rewrite pins");
    assert.deepEqual(JSON.parse(result.stdout), {
      valid: true,
      type: "ci",
      scope: "deps",
      breaking: true,
      description: "rewrite pins",
      bump: "major",
    });
  });

  for (const scope of ["", "a b", "a.b", "a:b", "a(b", "a)b", "a,b"]) {
    it(`rejects scope (${scope})`, () => {
      const result = validate(`fix(${scope}): handle it`);
      assert.equal(result.status, 1, result.stdout);
      assert.equal(JSON.parse(result.stdout).valid, false);
    });
  }
});

describe("ci.validate_pr_title: rejection and parsing details", () => {
  const rejected = [
    "add export command",
    "Feat: capitalised type",
    "FEAT: shouting type",
    "feat:no space",
    "feat : space before colon",
    "feat:  ",
    "feat: ",
    "feat:",
    "feature: unknown type",
    "wip: unknown type",
    ": no type",
    "feat(): empty scope",
    "feat!(scope): bang before scope",
    "feat!!: two bangs",
    "(feat): wrong shape",
  ];
  for (const title of rejected) {
    it(`rejects ${JSON.stringify(title)} with the format error`, () => {
      const result = validate(title);
      assert.equal(result.status, 1, result.stdout);
      assert.deepEqual(JSON.parse(result.stdout), {
        valid: false,
        type: null,
        scope: null,
        breaking: false,
        description: null,
        bump: null,
        error: `Message does not match conventional commit format: ${title}`,
      });
      assert.equal(result.stderr.trim(), `Message does not match conventional commit format: ${title}`.trim());
    });
  }

  for (const title of ["", "   ", "\n"]) {
    it(`rejects the empty title ${JSON.stringify(title)} with the empty-message error`, () => {
      const result = validate(title);
      assert.equal(result.status, 1, result.stdout);
      assert.deepEqual(JSON.parse(result.stdout), {
        valid: false,
        type: null,
        scope: null,
        breaking: false,
        description: null,
        bump: null,
        error: "Empty commit message",
      });
      assert.equal(result.stderr.trim(), "Empty commit message");
    });
  }

  it("validates only the first line: a title with a body is valid and the body is ignored", () => {
    const result = validate("feat: x\n\nbody text that is not a title");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      valid: true,
      type: "feat",
      scope: null,
      breaking: false,
      description: "x",
      bump: "minor",
    });
  });

  it("rejects an invalid first line even when a later line looks valid", () => {
    const result = validate("not valid\nfeat: x");
    assert.equal(result.status, 1, result.stdout);
    assert.equal(JSON.parse(result.stdout).valid, false);
  });

  it("trims trailing spaces on the first line before the body: description is exactly x", () => {
    const result = validate("feat: x  \nbody");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).description, "x");
  });

  it("handles CRLF line endings: description is exactly x", () => {
    const result = validate("feat: x\r\nbody");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).description, "x");
  });

  it("accepts a tab as the whitespace after the colon", () => {
    const result = validate("feat:\tx");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).description, "x");
  });

  it("trims surrounding whitespace before parsing", () => {
    const result = validate("  \n  feat: padded  \n");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).description, "padded");
  });

  it("keeps colons and punctuation inside the description", () => {
    const result = validate("fix: a: b (c) #1");
    assert.equal(JSON.parse(result.stdout).description, "a: b (c) #1");
  });

  it("requires the --title argument", () => {
    const result = python(["-m", "ci.validate_pr_title"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--title/);
  });

  it("prints the JSON result on one line ending with a newline", () => {
    const result = validate("feat: x");
    assert.match(result.stdout, /^\{.*\}\n$/);
  });
});

describe("ci.check_version_immutability", () => {
  function gitRepo(files = { "package.json": '{\n  "name": "x",\n  "version": "1.0.0"\n}\n' }) {
    const dir = mkdtempSync(path.join(tmpdir(), "version-immutability-"));
    created.push(dir);
    const git = (...args) => {
      const result = spawnSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: devNull,
          GIT_CONFIG_SYSTEM: devNull,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.invalid",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.invalid",
        },
      });
      assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    };
    git("init", "--quiet", "-b", "main");
    const write = (relPath, content) => {
      mkdirSync(path.dirname(path.join(dir, relPath)), { recursive: true });
      writeFileSync(path.join(dir, relPath), content);
    };
    for (const [relPath, content] of Object.entries(files)) write(relPath, content);
    git("add", ".");
    git("commit", "--quiet", "-m", "init");
    git("branch", "base");
    return { dir, git, write };
  }

  const check = (dir, baseRef = "base") => python(["-m", "ci.check_version_immutability", `--base-ref=${baseRef}`], dir);

  it("passes when the version is untouched, and the message names the base ref", () => {
    const { dir, git, write } = gitRepo();
    write("package.json", '{\n  "name": "y",\n  "version": "1.0.0"\n}\n');
    git("commit", "--quiet", "-am", "rename");
    const result = check(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "version immutability: no manual version edits against base");
    assert.equal(result.stderr, "");
  });

  it("rejects editing an empty version value", () => {
    const { dir, git, write } = gitRepo({ "package.json": '{\n  "version": ""\n}\n' });
    write("package.json", '{\n  "version": "1.0.0"\n}\n');
    git("commit", "--quiet", "-am", "fill version");
    assert.equal(check(dir).status, 1);
  });

  it("allows a version change in package-lock.json (only package.json is release-owned)", () => {
    const { dir, git, write } = gitRepo({
      "package.json": '{\n  "name": "x",\n  "version": "1.0.0"\n}\n',
      "package-lock.json": '{\n  "version": "1.0.0"\n}\n',
    });
    write("package-lock.json", '{\n  "version": "2.0.0"\n}\n');
    git("commit", "--quiet", "-am", "lock version");
    const result = check(dir);
    assert.equal(result.status, 0, result.stderr);
  });

  it("is not confused by a tag named like the version file (the -- pathspec separator)", () => {
    const { dir, git, write } = gitRepo();
    git("tag", "package.json");
    write("package.json", '{\n  "name": "y",\n  "version": "1.0.0"\n}\n');
    git("commit", "--quiet", "-am", "rename");
    const result = check(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no manual version edits/);
  });

  it("detects an edited version line that starts in the first column", () => {
    const { dir, git, write } = gitRepo({ "package.json": '"version": "1.0.0"\n' });
    write("package.json", '"version": "2.0.0"\n');
    git("commit", "--quiet", "-am", "bump");
    assert.equal(check(dir).status, 1);
  });

  it("passes when nothing changed at all", () => {
    const { dir } = gitRepo();
    assert.equal(check(dir).status, 0);
  });

  it("fails when the version line is edited, showing the offending line", () => {
    const { dir, git, write } = gitRepo();
    write("package.json", '{\n  "name": "x",\n  "version": "1.0.1"\n}\n');
    git("commit", "--quiet", "-am", "bump");
    const result = check(dir);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /::error::Version fields are managed by the release pipeline and must not be edited manually/);
    assert.ok(result.stderr.includes('-  "version": "1.0.0"'), result.stderr);
    assert.ok(!result.stderr.includes('+  "version"'), "only removed or modified lines are reported");
    assert.equal(result.stdout, "");
  });

  it("fails when the version line is deleted", () => {
    const { dir, git, write } = gitRepo();
    write("package.json", '{\n  "name": "x"\n}\n');
    git("commit", "--quiet", "-am", "drop version");
    const result = check(dir);
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes('-  "version": "1.0.0"'), result.stderr);
  });

  it("allows adding a version line (initial scaffolding)", () => {
    const { dir, git, write } = gitRepo({ "package.json": '{\n  "name": "x"\n}\n' });
    write("package.json", '{\n  "name": "x",\n  "version": "0.0.0"\n}\n');
    git("commit", "--quiet", "-am", "add version");
    const result = check(dir);
    assert.equal(result.status, 0, result.stderr);
  });

  const spacings = [
    ["compact", '{"name":"x","version":"1.0.0"}\n', '{"name":"x","version":"2.0.0"}\n'],
    ["spaced colon", '{\n  "version" :   "1.0.0"\n}\n', '{\n  "version" :   "2.0.0"\n}\n'],
    ["tab-indented", '{\n\t"version":\t"1.0.0"\n}\n', '{\n\t"version":\t"2.0.0"\n}\n'],
  ];
  for (const [name, before, after_] of spacings) {
    it(`fails on a ${name} version line edit`, () => {
      const { dir, git, write } = gitRepo({ "package.json": before });
      write("package.json", after_);
      git("commit", "--quiet", "-am", "bump");
      assert.equal(check(dir).status, 1);
    });
  }

  it("allows a version change in a file other than package.json", () => {
    const { dir, git, write } = gitRepo({
      "package.json": '{\n  "name": "x",\n  "version": "1.0.0"\n}\n',
      "other.json": '{\n  "version": "1.0.0"\n}\n',
    });
    write("other.json", '{\n  "version": "9.9.9"\n}\n');
    git("commit", "--quiet", "-am", "other version");
    const result = check(dir);
    assert.equal(result.status, 0, result.stderr);
  });

  it("allows changing other lines of package.json next to an unchanged version", () => {
    const { dir, git, write } = gitRepo();
    write("package.json", '{\n  "name": "x",\n  "description": "d",\n  "version": "1.0.0"\n}\n');
    git("commit", "--quiet", "-am", "describe");
    assert.equal(check(dir).status, 0);
  });

  it("compares the tips of base and HEAD (two-dot): a base that bumped the version after the branch point is reported", () => {
    // CI checks out the PR merge commit, which contains the base, so this is
    // the unmerged-branch shape; the two-dot diff is the pinned behavior.
    const { dir, git, write } = gitRepo();
    git("checkout", "--quiet", "base");
    write("package.json", '{\n  "name": "x",\n  "version": "1.1.0"\n}\n');
    git("commit", "--quiet", "-am", "release bump on base");
    git("checkout", "--quiet", "-b", "feature", "main");
    write("package.json", '{\n  "name": "z",\n  "version": "1.0.0"\n}\n');
    git("commit", "--quiet", "-am", "feature edit");
    const result = check(dir);
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes('-  "version": "1.1.0"'), result.stderr);
  });

  it("passes when HEAD merged the moved base (the CI merge-commit shape)", () => {
    const { dir, git, write } = gitRepo();
    git("checkout", "--quiet", "base");
    write("package.json", '{\n  "name": "x",\n  "version": "1.1.0"\n}\n');
    git("commit", "--quiet", "-am", "release bump on base");
    git("checkout", "--quiet", "-b", "feature", "main");
    write("notes.txt", "feature work\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "feature edit");
    git("merge", "--quiet", "--no-edit", "base");
    const result = check(dir);
    assert.equal(result.status, 0, result.stderr);
  });

  it("fails when the base ref does not exist", () => {
    const { dir } = gitRepo();
    const result = check(dir, "no-such-ref");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /::error::Failed to diff against no-such-ref:/);
    assert.equal(result.stdout, "");
  });

  for (const ref of [`--output=${path.join(tmpdir(), "ci-injected-output")}`, "-p", "--no-index"]) {
    it(`rejects a base ref that looks like an option (${ref})`, () => {
      const { dir } = gitRepo();
      const result = check(dir, ref);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /::error::Invalid base ref/);
      assert.ok(result.stderr.includes(ref));
      assert.equal(result.stdout, "");
    });
  }

  it("requires --base-ref", () => {
    const { dir } = gitRepo();
    const result = python(["-m", "ci.check_version_immutability"], dir);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--base-ref/);
  });
});
