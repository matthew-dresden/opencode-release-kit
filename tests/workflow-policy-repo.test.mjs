// Repository-level rules of scripts/workflow-policy.mjs: the required-file
// lists, dependabot, CODEOWNERS, the gitleaks configuration, composite
// actions, and the checkRepository wiring that ties them together.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import { parseDocument } from "yaml";

import {
  ACTION_FILE_NAMES,
  ACTION_SEARCH_ROOTS,
  CODEOWNERS_CRITICAL_FILES,
  CODEOWNERS_CRITICAL_PATHS,
  CODEOWNERS_CRITICAL_PROBE,
  CODEOWNERS_SIMULATED_PATHS,
  GOVERNANCE_FILES,
  PRIVILEGED_TRIGGERS,
  PRIVILEGED_TRIGGER_ALLOWLIST,
  REQUIRED_DEPENDABOT_ECOSYSTEMS,
  REQUIRED_WORKFLOWS,
  REQUIRED_WORKFLOW_CHECKS,
  checkCodeowners,
  checkDependabot,
  checkGitleaksBaseline,
  checkGitleaksConfig,
  checkReleaseBotLogin,
  checkRepository,
  checkRequiredJobs,
  checkWorkflow,
  listActionFiles,
  listWorkflowFiles,
} from "../scripts/workflow-policy.mjs";
import {
  EXPECTED_ACTION_FILE_NAMES,
  EXPECTED_ACTION_SEARCH_ROOTS,
  EXPECTED_CODEOWNERS_CRITICAL_FILES,
  EXPECTED_CODEOWNERS_CRITICAL_PATHS,
  EXPECTED_CODEOWNERS_PROBE,
  EXPECTED_CODEOWNERS_SIMULATED_PATHS,
  EXPECTED_GOVERNANCE_FILES,
  EXPECTED_PRIVILEGED_TRIGGERS,
  EXPECTED_PRIVILEGED_TRIGGER_ALLOWLIST,
  EXPECTED_REQUIRED_WORKFLOWS,
  EXPECTED_REQUIRED_WORKFLOW_CHECKS,
  INLINE_ALLOW_MARKER,
  REPO_ROOT,
  SHA,
  badAction,
  cleanupScratch,
  compositeAction,
  goodAction,
  joinSteps,
  located,
  makeTempDir,
  runScript,
  scratchRepo,
  symlinkAt,
  workflow,
  writeRepoFile,
} from "./helpers/fixtures.mjs";

after(cleanupScratch);

const rules = (violations) => violations.map((v) => v.rule);
const real = (relPath) => readFileSync(path.join(REPO_ROOT, relPath), "utf8");

describe("the policy's own lists, against independently hard-coded expectations", () => {
  it("REQUIRED_WORKFLOWS", () => {
    assert.deepEqual([...REQUIRED_WORKFLOWS].sort(), EXPECTED_REQUIRED_WORKFLOWS);
  });

  it("REQUIRED_WORKFLOW_CHECKS", () => {
    assert.deepEqual(REQUIRED_WORKFLOW_CHECKS, EXPECTED_REQUIRED_WORKFLOW_CHECKS);
  });

  it("REQUIRED_WORKFLOWS is derived from the keys of REQUIRED_WORKFLOW_CHECKS, in the same order", () => {
    assert.deepEqual([...REQUIRED_WORKFLOWS], Object.keys(REQUIRED_WORKFLOW_CHECKS));
  });

  it("GOVERNANCE_FILES", () => {
    assert.deepEqual([...GOVERNANCE_FILES].sort(), EXPECTED_GOVERNANCE_FILES);
  });

  it("REQUIRED_DEPENDABOT_ECOSYSTEMS", () => {
    assert.deepEqual([...REQUIRED_DEPENDABOT_ECOSYSTEMS].sort(), ["github-actions", "npm"]);
  });

  it("CODEOWNERS_CRITICAL_PATHS", () => {
    assert.deepEqual([...CODEOWNERS_CRITICAL_PATHS].sort(), EXPECTED_CODEOWNERS_CRITICAL_PATHS);
  });

  it("CODEOWNERS_CRITICAL_FILES", () => {
    assert.deepEqual([...CODEOWNERS_CRITICAL_FILES].sort(), EXPECTED_CODEOWNERS_CRITICAL_FILES);
  });

  it("CODEOWNERS_CRITICAL_PROBE", () => {
    assert.equal(CODEOWNERS_CRITICAL_PROBE, EXPECTED_CODEOWNERS_PROBE);
  });

  it("CODEOWNERS_SIMULATED_PATHS", () => {
    assert.deepEqual([...CODEOWNERS_SIMULATED_PATHS].sort(), EXPECTED_CODEOWNERS_SIMULATED_PATHS);
  });

  it("every critical directory and gate file has a simulated path at or below it", () => {
    for (const critical of [...EXPECTED_CODEOWNERS_CRITICAL_PATHS, ...EXPECTED_CODEOWNERS_CRITICAL_FILES]) {
      assert.ok(EXPECTED_CODEOWNERS_SIMULATED_PATHS.some((p) => p === critical || p.startsWith(`${critical}/`)), critical);
    }
  });

  it("ACTION_SEARCH_ROOTS", () => {
    assert.deepEqual([...ACTION_SEARCH_ROOTS], EXPECTED_ACTION_SEARCH_ROOTS);
  });

  it("ACTION_FILE_NAMES", () => {
    assert.deepEqual([...ACTION_FILE_NAMES], EXPECTED_ACTION_FILE_NAMES);
  });

  it("PRIVILEGED_TRIGGERS", () => {
    assert.deepEqual([...PRIVILEGED_TRIGGERS], EXPECTED_PRIVILEGED_TRIGGERS);
  });

  it("PRIVILEGED_TRIGGER_ALLOWLIST is empty: approving a workflow is an owner decision made in a reviewed change", () => {
    assert.deepEqual([...PRIVILEGED_TRIGGER_ALLOWLIST], EXPECTED_PRIVILEGED_TRIGGER_ALLOWLIST);
  });

  for (const file of EXPECTED_GOVERNANCE_FILES) {
    it(`the real repository has a non-empty ${file}`, () => {
      assert.ok(real(file).trim().length > 0);
    });
  }
});

describe("checkRepository on the real repository", () => {
  it("reports nothing", () => {
    assert.deepEqual(checkRepository(REPO_ROOT), []);
  });

  it("a pristine scratch copy reports nothing (guards the harness)", () => {
    assert.deepEqual(checkRepository(scratchRepo()), []);
  });
});

describe("checkRepository: required workflows and governance files", () => {
  for (const required of EXPECTED_REQUIRED_WORKFLOWS) {
    it(`reports exactly the missing required workflow ${required}`, () => {
      const dir = scratchRepo();
      rmSync(path.join(dir, ".github", "workflows", required));
      const violations = checkRepository(dir);
      assert.deepEqual(rules(violations), ["required-workflow"]);
      assert.equal(violations[0].file, `.github/workflows/${required}`);
      assert.ok(violations[0].message.includes(required), violations[0].message);
    });
  }

  for (const file of EXPECTED_GOVERNANCE_FILES) {
    it(`reports exactly the missing governance file ${file}`, () => {
      const dir = scratchRepo();
      rmSync(path.join(dir, file));
      const violations = checkRepository(dir);
      assert.deepEqual(rules(violations), ["governance-file"]);
      assert.equal(violations[0].file, file);
      assert.ok(violations[0].message.includes("missing") && violations[0].message.includes(file), violations[0].message);
    });

    it(`reports exactly the empty governance file ${file}`, () => {
      const dir = scratchRepo();
      writeFileSync(path.join(dir, file), "  \n\t\n");
      const violations = checkRepository(dir);
      assert.deepEqual(rules(violations), ["governance-file"]);
      assert.equal(violations[0].file, file);
      assert.ok(violations[0].message.includes("empty") && violations[0].message.includes(file), violations[0].message);
    });
  }

  it("fails loudly when the workflows directory is missing", () => {
    assert.throws(() => checkRepository(makeTempDir("no-workflows")), /workflows directory is missing/);
  });

  it("discovers .yml and .yaml workflow files and ignores other extensions", () => {
    const dir = scratchRepo();
    const bad = workflow({ checkoutUses: "actions/checkout@v7" });
    writeRepoFile(dir, ".github/workflows/extra.yml", bad);
    writeRepoFile(dir, ".github/workflows/other.yaml", bad);
    writeRepoFile(dir, ".github/workflows/notes.txt", "not a workflow");
    const violations = checkRepository(dir);
    assert.deepEqual(violations.map((v) => `${v.file}:${v.rule}`).sort(), ["extra.yml:unpinned-action", "other.yaml:unpinned-action"]);
  });

  it("reports a violation in each real workflow when it is mutated", () => {
    // codeql.yml has no run steps, so it has no shell to mutate.
    for (const name of ["actionlint.yml", "ci.yml", "security.yml"]) {
      const dir = scratchRepo();
      const file = path.join(dir, ".github", "workflows", name);
      writeFileSync(file, readFileSync(file, "utf8").replace(/shell: bash/, "shell: sh"));
      const violations = checkRepository(dir);
      assert.ok(violations.some((v) => v.file === name && v.rule === "missing-shell"), `${name}: ${JSON.stringify(violations)}`);
    }
  });

  it("reports an actionlint.yml that gained a paths filter", () => {
    const dir = scratchRepo();
    const file = path.join(dir, ".github", "workflows", "actionlint.yml");
    writeFileSync(file, readFileSync(file, "utf8").replace("pull_request:", "pull_request:\n    paths:\n      - 'x/**'"));
    assert.deepEqual(rules(checkRepository(dir)), ["actionlint-paths-filter"]);
  });
});

describe("checkRepository: privileged triggers", () => {
  const triggers = [
    ["pull_request_target as a mapping", "pull_request_target", "on:\n  pull_request_target:"],
    ["pull_request_target as a string", "pull_request_target", "on: pull_request_target"],
    ["workflow_run as a mapping", "workflow_run", "on:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]"],
    ["workflow_run in an array", "workflow_run", "on: [push, workflow_run]"],
  ];
  for (const [name, trigger, on] of triggers) {
    for (const extension of ["yml", "yaml"]) {
      it(`reports ${name} in an extra .${extension} workflow, with the default (empty) allowlist`, () => {
        const dir = scratchRepo();
        writeRepoFile(dir, `.github/workflows/extra.${extension}`, workflow({ on }));
        const violations = checkRepository(dir);
        assert.deepEqual(violations.map((v) => `${v.file}:${v.rule}`), [`extra.${extension}:privileged-trigger`]);
        assert.ok(violations[0].message.includes(`"${trigger}"`), violations[0].message);
      });
    }
  }

  it("reports a privileged trigger even when the extra workflow has the name of an approved-looking file", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".github/workflows/approved.yml", workflow({ on: "on: pull_request_target" }));
    assert.deepEqual(rules(checkRepository(dir)), ["privileged-trigger"]);
  });

  it("reports a privileged trigger added to a real workflow", () => {
    const dir = scratchRepo();
    const file = path.join(dir, ".github", "workflows", "ci.yml");
    const before = readFileSync(file, "utf8");
    const after_ = before.replace(/^on:\n/m, "on:\n  workflow_run:\n    workflows: [other]\n");
    assert.notEqual(after_, before, "the replacement must change the workflow");
    writeFileSync(file, after_);
    const violations = checkRepository(dir);
    assert.deepEqual(violations.map((v) => `${v.file}:${v.rule}`), ["ci.yml:privileged-trigger"]);
  });

  it("reports nothing about privileged triggers for the real repository", () => {
    assert.deepEqual(checkRepository(REPO_ROOT).filter((v) => v.rule === "privileged-trigger"), []);
    for (const name of listWorkflowFiles(REPO_ROOT)) {
      const text = real(path.join(".github", "workflows", name));
      assert.deepEqual(checkWorkflow(name, text).filter((v) => v.rule === "privileged-trigger"), [], name);
    }
  });
});

describe("checkRepository: wiring of dependabot, CODEOWNERS and the gitleaks checks", () => {
  it("runs the dependabot checks over .github/dependabot.yml", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".github/dependabot.yml", real(".github/dependabot.yml").replace(/package-ecosystem: "npm"/, 'package-ecosystem: "pip"'));
    const violations = checkRepository(dir);
    assert.deepEqual(rules(violations), ["dependabot-ecosystem"]);
    assert.equal(violations[0].file, ".github/dependabot.yml");
    assert.ok(violations[0].message.includes("npm"));
  });

  it("runs the CODEOWNERS checks over .github/CODEOWNERS", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".github/CODEOWNERS", "/.github/** @a\n/infra/** @a\n/actions/** @a\n/scripts/workflow-policy.mjs @a\n/scripts/check-workflows.mjs @a\n/.gitleaks-baseline.json @a\n");
    const violations = checkRepository(dir);
    assert.deepEqual(rules(violations), ["codeowners-default"]);
    assert.equal(violations[0].file, ".github/CODEOWNERS");
    assert.ok(violations[0].message.includes('"*" rule'), violations[0].message);
  });

  it("flags a root .gitleaksignore", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".gitleaksignore", "abc:def:generic-api-key:1\n");
    const violations = checkRepository(dir);
    assert.deepEqual(rules(violations), ["gitleaks-ignore-file"]);
    assert.equal(violations[0].file, ".gitleaksignore");
    assert.ok(violations[0].message.includes(".gitleaksignore must not exist"), violations[0].message);
  });

  it("flags an inline allow marker in any file, naming it", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "src/deep/thing.js", `const k = "x"; // ${INLINE_ALLOW_MARKER}\n`);
    const violations = checkRepository(dir);
    assert.deepEqual(rules(violations), ["gitleaks-inline-allow"]);
    assert.equal(violations[0].file, "src/deep/thing.js");
    assert.ok(violations[0].message.includes("src/deep/thing.js") && violations[0].message.includes("allow marker"), violations[0].message);
  });

  it("flags the inline allow marker in a governance file too", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "README.md", `# x\n${INLINE_ALLOW_MARKER}\n`);
    assert.deepEqual(rules(checkRepository(dir)), ["gitleaks-inline-allow"]);
  });

  it("does not scan node_modules or .git for the marker", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "node_modules/pkg/index.js", INLINE_ALLOW_MARKER);
    writeRepoFile(dir, ".git/info/exclude", INLINE_ALLOW_MARKER);
    assert.deepEqual(checkRepository(dir), []);
  });

  it("skips binary files when scanning for the marker", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "blob.bin", `\u0000${INLINE_ALLOW_MARKER}`);
    assert.deepEqual(checkRepository(dir), []);
  });

  it("runs the baseline checks over .gitleaks-baseline.json", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".gitleaks-baseline.json", '[{"RuleID":"generic-api-key"}]');
    const violations = checkRepository(dir);
    assert.deepEqual(rules(violations), ["gitleaks-baseline"]);
    assert.equal(violations[0].file, ".gitleaks-baseline.json");
  });

  it("runs the config checks over .gitleaks.toml", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".gitleaks.toml", "[extend]\nuseDefault = false\n");
    const violations = checkRepository(dir);
    assert.deepEqual(rules(violations), ["gitleaks-config"]);
    assert.equal(violations[0].file, ".gitleaks.toml");
  });
});

describe("checkRepository: composite actions", () => {
  const good = joinSteps(`- uses: actions/checkout@${SHA} # v1.2.3\n        with:\n          persist-credentials: false`, runScript("echo hi"));

  it("tolerates a repository with no actions directory", () => {
    assert.deepEqual(listActionFiles(makeTempDir("no-actions")), []);
  });

  it("covers a present, compliant action with no violations", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "actions/good/action.yml", compositeAction(good));
    assert.deepEqual(checkRepository(dir), []);
  });

  it("applies the step rules to actions/**/action.yml and names the relative path", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "actions/bad/action.yml", compositeAction(joinSteps(runScript("echo hi", { shell: null }))));
    const violations = checkRepository(dir);
    assert.deepEqual(rules(violations), ["missing-shell"]);
    assert.equal(violations[0].file, "actions/bad/action.yml");
  });

  it("walks nested directories and the .yaml extension", () => {
    const dir = scratchRepo();
    const bad = compositeAction(joinSteps(runScript("echo hi", { shell: null })));
    writeRepoFile(dir, "actions/a/b/c/action.yaml", bad);
    writeRepoFile(dir, "actions/a/b/c/readme.md", "not an action");
    const violations = checkRepository(dir);
    assert.deepEqual(violations.map((v) => `${v.file}:${v.rule}`), ["actions/a/b/c/action.yaml:missing-shell"]);
  });

  it("ignores files that merely look like action files", () => {
    const dir = makeTempDir("actions-lookalike");
    for (const rel of ["actions/x/notaction.yml", "actions/x/action.yml.bak", "actions/x/my-action.yaml", "actions/x/action.json", "actions/notaction.yml"]) {
      writeRepoFile(dir, rel, "x");
    }
    assert.deepEqual(listActionFiles(dir), []);
  });

  it("finds action.yml and action.yaml at any depth", () => {
    const dir = makeTempDir("actions-found");
    for (const rel of ["actions/action.yml", "actions/a/action.yaml", "actions/a/b/action.yml"]) writeRepoFile(dir, rel, "x");
    assert.deepEqual(listActionFiles(dir), ["actions/a/action.yaml", "actions/a/b/action.yml", "actions/action.yml"]);
  });

  it("lists action files sorted by path", () => {
    const dir = makeTempDir("actions-list");
    writeRepoFile(dir, "actions/z/action.yml", "x");
    writeRepoFile(dir, "actions/a/action.yml", "x");
    writeRepoFile(dir, "actions/m/other.yml", "x");
    assert.deepEqual(listActionFiles(dir), ["actions/a/action.yml", "actions/z/action.yml"]);
  });
});

describe("checkRepository: no directory is skipped inside the action search roots", () => {
  for (const rel of ["actions/node_modules/x/action.yml", ".github/actions/node_modules/x/action.yml", "actions/.git/x/action.yml", ".github/node_modules/action.yml"]) {
    it(`lists and checks ${rel}`, () => {
      const dir = scratchRepo();
      writeRepoFile(dir, rel, badAction);
      assert.ok(listActionFiles(dir).includes(rel), JSON.stringify(listActionFiles(dir)));
      assert.deepEqual(checkRepository(dir).map((v) => `${v.file}:${v.rule}`), [`${rel}:missing-shell`]);
    });
  }

  it("still skips node_modules and .git for the repository-wide inline allow marker walk, even below an action root", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "actions/node_modules/pkg/index.js", INLINE_ALLOW_MARKER);
    writeRepoFile(dir, ".github/node_modules/pkg/index.js", INLINE_ALLOW_MARKER);
    assert.deepEqual(checkRepository(dir), []);
  });
});

describe("checkRepository: symlinks under the action search roots", () => {
  // A scratch repository plus a real directory (outside the action roots) a link can point at.
  function repoWithTarget() {
    const dir = scratchRepo();
    writeRepoFile(dir, "tools/real/action.yml", badAction);
    writeRepoFile(dir, "tools/file.yml", "x: 1\n");
    return dir;
  }

  it("reports a symlinked action file under its relative path, and does not follow it", () => {
    const dir = repoWithTarget();
    symlinkAt(dir, "../../tools/real/action.yml", "actions/x/action.yml");
    const violations = checkRepository(dir);
    assert.deepEqual(located(violations), ["actions/x/action.yml:symlink-in-action-roots"]);
    assert.ok(violations[0].message.includes("actions/x/action.yml") && violations[0].message.includes("symbolic link") && violations[0].message.includes("which the scan never follows"), violations[0].message);
    assert.deepEqual(listActionFiles(dir), []);
  });

  it("reports a symlinked directory and does not follow it (the bad action behind it is not read)", () => {
    const dir = repoWithTarget();
    symlinkAt(dir, "../tools/real", "actions/linked");
    assert.deepEqual(located(checkRepository(dir)), ["actions/linked:symlink-in-action-roots"]);
    assert.deepEqual(listActionFiles(dir), []);
  });

  it("reports a symlink under .github, below a subdirectory and inside a node_modules directory", () => {
    const dir = repoWithTarget();
    symlinkAt(dir, "../../tools/real", ".github/actions/ln");
    symlinkAt(dir, "../../../tools/file.yml", ".github/workflows/sub/deep.yml");
    symlinkAt(dir, "../../tools/real", "actions/node_modules/pkg");
    assert.deepEqual(located(checkRepository(dir)), [
      ".github/actions/ln:symlink-in-action-roots",
      ".github/workflows/sub/deep.yml:symlink-in-action-roots",
      "actions/node_modules/pkg:symlink-in-action-roots",
    ]);
  });

  it("reports a symlinked workflow file in .github/workflows", () => {
    const dir = repoWithTarget();
    symlinkAt(dir, "ci.yml", ".github/workflows/alias.yml");
    assert.deepEqual(located(checkRepository(dir)), [".github/workflows/alias.yml:symlink-in-action-roots"]);
  });

  it("reports a dangling symlink (nothing is silently skipped)", () => {
    const dir = repoWithTarget();
    symlinkAt(dir, "../nowhere", "actions/dangling");
    assert.deepEqual(located(checkRepository(dir)), ["actions/dangling:symlink-in-action-roots"]);
  });

  it("reports a search root that is itself a symlink, and does not walk through it", () => {
    const dir = repoWithTarget();
    symlinkAt(dir, "tools", "actions");
    assert.deepEqual(located(checkRepository(dir)), ["actions:symlink-in-action-roots"]);
    assert.deepEqual(listActionFiles(dir), []);
  });

  it("reports a dangling search root symlink", () => {
    const dir = repoWithTarget();
    symlinkAt(dir, "nowhere", "actions");
    assert.deepEqual(located(checkRepository(dir)), ["actions:symlink-in-action-roots"]);
  });

  it("does not report a symlink outside the action roots", () => {
    const dir = repoWithTarget();
    symlinkAt(dir, "tools/real", "docs-link");
    assert.deepEqual(checkRepository(dir), []);
  });

  it("reports every symlink in sorted order, one violation each", () => {
    const dir = repoWithTarget();
    symlinkAt(dir, "../tools/file.yml", "actions/b.yml");
    symlinkAt(dir, "../tools/file.yml", "actions/a.yml");
    assert.deepEqual(located(checkRepository(dir)), ["actions/a.yml:symlink-in-action-roots", "actions/b.yml:symlink-in-action-roots"]);
  });
});

describe("checkRepository: composite actions under .github and case-insensitive names", () => {
  for (const rel of [
    ".github/actions/x/action.yml",
    ".github/actions/x/action.yaml",
    ".github/actions/x/ACTION.YML",
    ".github/actions/x/Action.Yaml",
    ".github/a/b/c/d/action.yml",
    ".github/workflows/sub/action.yml",
    "actions/x/ACTION.YML",
    "actions/x/Action.Yaml",
  ]) {
    it(`reports a bad composite action at ${rel} under its relative path`, () => {
      const dir = scratchRepo();
      writeRepoFile(dir, rel, badAction);
      assert.deepEqual(located(checkRepository(dir)), [`${rel}:missing-shell`]);
    });

    it(`accepts a good composite action at ${rel}`, () => {
      const dir = scratchRepo();
      writeRepoFile(dir, rel, goodAction);
      assert.deepEqual(checkRepository(dir), []);
    });
  }

  it("finds actions under both roots, in sorted order, without duplicates", () => {
    const dir = makeTempDir("actions-both-roots");
    for (const rel of ["actions/z/action.yml", ".github/actions/m/action.yaml", "actions/a/ACTION.YML", ".github/workflows/sub/action.yml"]) {
      writeRepoFile(dir, rel, "x");
    }
    assert.deepEqual(listActionFiles(dir), [
      ".github/actions/m/action.yaml",
      ".github/workflows/sub/action.yml",
      "actions/a/ACTION.YML",
      "actions/z/action.yml",
    ]);
  });

  it("works with only .github present", () => {
    const dir = makeTempDir("actions-only-github");
    writeRepoFile(dir, ".github/actions/x/action.yml", "x");
    assert.deepEqual(listActionFiles(dir), [".github/actions/x/action.yml"]);
  });

  it("works with only actions present", () => {
    const dir = makeTempDir("actions-only-actions");
    writeRepoFile(dir, "actions/x/action.yml", "x");
    assert.deepEqual(listActionFiles(dir), ["actions/x/action.yml"]);
  });

  it("finds an action sitting directly in a search root", () => {
    const dir = makeTempDir("actions-at-root");
    writeRepoFile(dir, ".github/action.yml", "x");
    assert.deepEqual(listActionFiles(dir), [".github/action.yml"]);
  });

  it("ignores look-alikes under .github", () => {
    const dir = makeTempDir("github-lookalike");
    for (const rel of [
      ".github/actions/x/notaction.yml",
      ".github/actions/x/action.yml.bak",
      ".github/actions/x/my-action.yaml",
      ".github/actions/x/action.json",
      ".github/notaction.yml",
      ".github/actions/x/ACTION.YML.bak",
    ]) {
      writeRepoFile(dir, rel, "x");
    }
    assert.deepEqual(listActionFiles(dir), []);
  });

  it("rejects a non-composite action file under .github (its code is not scanned)", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".github/actions/js/action.yml", "name: js\ndescription: d\nruns:\n  using: node20\n  main: index.js\n");
    const violations = checkRepository(dir);
    assert.deepEqual(located(violations), [".github/actions/js/action.yml:non-composite-local-action"]);
    assert.ok(violations[0].message.includes('"node20"'), violations[0].message);
  });

  it("throws, naming the file, on an unparseable action under .github", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".github/actions/broken/action.yml", "runs: [unclosed\n");
    assert.throws(() => checkRepository(dir), /\.github\/actions\/broken\/action\.yml/);
  });

  it("reports a bad step in an uppercase-named workflow and lists it", () => {
    const dir = scratchRepo();
    // BADSHELL.YML, not RELEASE.YML: the real workflows include release.yml, and
    // a fixture whose name differs only in case would collide on a
    // case-insensitive checkout instead of adding a file.
    writeRepoFile(dir, ".github/workflows/BADSHELL.YML", workflow({ runStep: "- name: bad\n        run: echo hi" }));
    writeRepoFile(dir, ".github/workflows/Deploy.Yaml", workflow());
    assert.deepEqual(located(checkRepository(dir)), ["BADSHELL.YML:missing-shell"]);
    assert.deepEqual(listWorkflowFiles(dir), ["BADSHELL.YML", "Deploy.Yaml", "actionlint.yml", "ci.yml", "codeql.yml", "mutation-report.yml", "release.yml", "secret-probe.yml", "security.yml", "verdict-gate-demo.yml"]);
  });

  it("does not list names that merely contain a workflow extension", () => {
    const dir = scratchRepo();
    for (const name of ["x.yml.bak", "yml", "yaml", "x.YML.bak", "ci.ymll"]) writeRepoFile(dir, `.github/workflows/${name}`, "x");
    assert.deepEqual(listWorkflowFiles(dir), ["actionlint.yml", "ci.yml", "codeql.yml", "mutation-report.yml", "release.yml", "secret-probe.yml", "security.yml", "verdict-gate-demo.yml"]);
  });
});

describe("checkRepository: only composite actions may live in the scanned roots", () => {
  const nonComposite = (using, extra = "  main: index.js\n") => `name: x\ndescription: d\nruns:\n  using: ${using}\n${extra}`;

  for (const [rel, using] of [
    ["actions/js/action.yml", "node20"],
    ["actions/img/action.yaml", "docker"],
    [".github/actions/js/ACTION.YML", "NODE20"],
    [".github/actions/img/action.yml", "Docker"],
    ["actions/old/action.yml", "node16"],
  ]) {
    it(`reports ${rel} (using: ${using}) as non-composite-local-action, naming the file and the value`, () => {
      const dir = scratchRepo();
      writeRepoFile(dir, rel, nonComposite(using));
      const violations = checkRepository(dir);
      assert.deepEqual(located(violations), [`${rel}:non-composite-local-action`]);
      const { message } = violations[0];
      assert.ok(message.includes(rel) && message.includes(`"${using}"`), message);
      assert.ok(message.includes("only composite actions may live") && message.includes("not scanned"), message);
      assert.ok(message.includes("the repository root's action file"), message);
    });
  }

  it("throws, naming the file, on an action without runs.using", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "actions/x/action.yml", "name: x\ndescription: d\nruns:\n  main: index.js\n");
    assert.throws(() => checkRepository(dir), /actions\/x\/action\.yml: .*runs\.using/);
  });
});

describe("checkRepository: the repository root's own action file is scanned", () => {
  for (const name of ["action.yml", "action.yaml", "ACTION.YML", "Action.Yaml"]) {
    it(`reports a bad composite action ${name} in the repository root under its bare name`, () => {
      const dir = scratchRepo();
      writeRepoFile(dir, name, badAction);
      assert.deepEqual(located(checkRepository(dir)), [`${name}:missing-shell`]);
      assert.deepEqual(listActionFiles(dir), [name]);
    });

    it(`accepts a good composite action ${name} in the repository root`, () => {
      const dir = scratchRepo();
      writeRepoFile(dir, name, goodAction);
      assert.deepEqual(checkRepository(dir), []);
    });
  }

  it("reports a non-composite action file in the repository root", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "action.yml", "name: js\ndescription: d\nruns:\n  using: node20\n  main: index.js\n");
    assert.deepEqual(located(checkRepository(dir)), ["action.yml:non-composite-local-action"]);
  });

  it("throws, naming the file, on an unparseable root action file", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "action.yml", "runs: [unclosed\n");
    assert.throws(() => checkRepository(dir), /action\.yml: invalid YAML/);
  });

  it("lists the root action file together with the ones under the roots, sorted", () => {
    const dir = makeTempDir("actions-root-and-roots");
    for (const rel of ["actions/z/action.yml", "action.yaml", ".github/actions/m/action.yml"]) writeRepoFile(dir, rel, "x");
    assert.deepEqual(listActionFiles(dir), [".github/actions/m/action.yml", "action.yaml", "actions/z/action.yml"]);
  });

  it("does not list look-alikes in the root, a directory named action.yml, or an action file in another root-level directory", () => {
    const dir = makeTempDir("actions-root-lookalike");
    for (const rel of ["notaction.yml", "action.yml.bak", "my-action.yaml", "action.json", "tools/action.yml", "docs/ACTION.YAML"]) {
      writeRepoFile(dir, rel, "x");
    }
    writeRepoFile(dir, "action.yaml/inner.txt", "x");
    assert.deepEqual(listActionFiles(dir), []);
  });

  it("reports a root-level symlink named like an action file under its bare name, and does not follow it", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "tools/real/action.yml", badAction);
    symlinkAt(dir, "tools/real/action.yml", "action.yml");
    const violations = checkRepository(dir);
    assert.deepEqual(located(violations), ["action.yml:symlink-in-action-roots"]);
    assert.ok(violations[0].message.includes("action.yml") && violations[0].message.includes("symbolic link") && violations[0].message.includes("which the scan never follows"), violations[0].message);
    assert.deepEqual(listActionFiles(dir), []);
  });

  it("reports a dangling root-level action symlink in any case", () => {
    const dir = scratchRepo();
    symlinkAt(dir, "nowhere", "ACTION.YAML");
    assert.deepEqual(located(checkRepository(dir)), ["ACTION.YAML:symlink-in-action-roots"]);
  });

  it("does not report a root-level symlink that is not named like an action file", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, "tools/file.yml", "x: 1\n");
    symlinkAt(dir, "tools/file.yml", "linked.yml");
    assert.deepEqual(checkRepository(dir), []);
  });
});

describe("checkDependabot", () => {
  const entry = (ecosystem, extra = '    directory: "/"') =>
    `  - package-ecosystem: "${ecosystem}"\n${extra}\n    schedule:\n      interval: weekly\n    cooldown:\n      default-days: 7\n`;
  const file = (...entries) => `version: 2\nupdates:\n${entries.join("")}`;
  const both = file(entry("github-actions"), entry("npm"));

  it("accepts the real dependabot.yml", () => {
    assert.deepEqual(checkDependabot(real(".github/dependabot.yml")), []);
  });

  it("accepts github-actions + npm", () => {
    assert.deepEqual(checkDependabot(both), []);
  });

  it("accepts the `directories:` form listing /", () => {
    const text = file(entry("github-actions", '    directories: ["/", "/sub"]'), entry("npm", "    directories:\n      - /"));
    assert.deepEqual(checkDependabot(text), []);
  });

  for (const missing of ["github-actions", "npm"]) {
    it(`reports ${missing} missing`, () => {
      const present = ["github-actions", "npm"].filter((e) => e !== missing);
      const violations = checkDependabot(file(...present.map((e) => entry(e))));
      assert.deepEqual(rules(violations), ["dependabot-ecosystem"]);
      assert.ok(violations[0].message.includes(`"${missing}"`));
      assert.equal(violations[0].file, ".github/dependabot.yml");
    });
  }

  it("reports both ecosystems when updates is absent or not a list", () => {
    assert.deepEqual(rules(checkDependabot("version: 2\n")), ["dependabot-ecosystem", "dependabot-ecosystem"]);
    assert.deepEqual(rules(checkDependabot("version: 2\nupdates: nope\n")), ["dependabot-ecosystem", "dependabot-ecosystem"]);
  });

  it("reports an ecosystem declared only for a directory other than /", () => {
    const text = file(entry("github-actions"), entry("npm", '    directory: "/sub"'));
    assert.deepEqual(rules(checkDependabot(text)), ["dependabot-ecosystem"]);
  });

  it("reports directories that do not include /", () => {
    const text = file(entry("github-actions"), entry("npm", "    directories: [/a, /b]"));
    assert.deepEqual(rules(checkDependabot(text)), ["dependabot-ecosystem"]);
  });

  it("tolerates a null entry and a second entry for the same ecosystem", () => {
    const text = `${both}  -\n${entry("npm", '    directory: "/sub"')}`;
    assert.deepEqual(checkDependabot(text), []);
  });

  it("reports an entry without a cooldown, naming the ecosystem", () => {
    const text = file(entry("github-actions"), `  - package-ecosystem: "npm"\n    directory: "/"\n    schedule:\n      interval: weekly\n`);
    const violations = checkDependabot(text);
    assert.deepEqual(rules(violations), ["dependabot-cooldown"]);
    assert.ok(violations[0].message.includes('"npm"'));
  });

  for (const days of ["0", "-1", "soon", "1.5"]) {
    it(`reports a cooldown default-days of ${days}`, () => {
      const text = both.replace(/default-days: 7/, `default-days: ${days}`);
      assert.deepEqual(rules(checkDependabot(text)), ["dependabot-cooldown"]);
    });
  }

  it("accepts a cooldown of 1 day", () => {
    assert.deepEqual(checkDependabot(both.replace(/default-days: 7/g, "default-days: 1")), []);
  });

  it("fails loudly on invalid YAML", () => {
    assert.throws(() => checkDependabot("updates: [unclosed"), /dependabot\.yml: invalid YAML/);
  });
});

describe("checkCodeowners", () => {
  const owners = (...lines) => `${lines.join("\n")}\n`;
  const critical = [".github/** @a", "infra/** @a", "actions/** @a", "scripts/workflow-policy.mjs @a", "scripts/check-workflows.mjs @a", ".gitleaks-baseline.json @a"];
  const everyCritical = [...EXPECTED_CODEOWNERS_CRITICAL_PATHS, ...EXPECTED_CODEOWNERS_CRITICAL_FILES];
  // The default rule, then the pins; `extra` lines come after them.
  const pinnedWith = (...extra) => owners("* @a", ...critical, ...extra);
  // The line number of the first line after the default rule and the pins.
  const FIRST_LINE_AFTER_PINS = critical.length + 2;

  const SIMULATED = EXPECTED_CODEOWNERS_SIMULATED_PATHS;
  const WORKFLOW_PATHS = SIMULATED.filter((p) => p.startsWith(".github/workflows/"));
  const GITHUB_PATHS = SIMULATED.filter((p) => p.startsWith(".github/"));
  // The gate scripts (the exact-path pins under scripts/); the gitleaks baseline
  // is also a critical file, but it lives at the root, so scripts patterns do
  // not touch it.
  const GATE_SCRIPT_PATHS = EXPECTED_CODEOWNERS_CRITICAL_FILES.filter((p) => p.startsWith("scripts/"));
  const TOP_LEVEL_PATHS = ["package-lock.json", "package.json"];
  // The simulated paths a violation names (each quoted in its message), sorted.
  const namedPaths = (violation) => SIMULATED.filter((p) => violation.message.includes(`"${p}"`)).sort();

  it("accepts the real CODEOWNERS unchanged (the simulation evaluates every simulated path as owned)", () => {
    assert.deepEqual(checkCodeowners(real(".github/CODEOWNERS")), []);
  });

  it("accepts anchored directory forms", () => {
    const gate = ["/scripts/workflow-policy.mjs @a", "/scripts/check-workflows.mjs @a", "/.gitleaks-baseline.json @a"];
    assert.deepEqual(checkCodeowners(owners("* @a", "/.github/ @a", "/infra/ @a", "/actions/ @a", ...gate)), []);
    assert.deepEqual(checkCodeowners(owners("* @a", "/.github/** @a", "/infra/** @a", "/actions/** @a", ...gate)), []);
    assert.deepEqual(checkCodeowners(owners("* @a", ".github/** @a", "infra/** @a", "actions/** @a", ...gate)), []);
    assert.deepEqual(checkCodeowners(owners("* @a", ".github @a", "infra @a", "actions @a", ...gate)), []);
  });

  it("accepts team and email owners and several owners", () => {
    assert.deepEqual(checkCodeowners(owners("* @org/team a@example.com @b", ...critical)), []);
  });

  const goodOwners = ["@first.last", "@org/team-x.y", "abc@example.com", "@a   @b"];
  for (const line of goodOwners) {
    it(`accepts the owner list ${JSON.stringify(line)}`, () => {
      assert.deepEqual(checkCodeowners(owners(`* ${line}`, ...critical)), []);
    });
  }

  it("accepts runs of spaces and tabs between the pattern and the owner", () => {
    assert.deepEqual(checkCodeowners(owners("*   @a", ...critical)), []);
    assert.deepEqual(checkCodeowners(owners("*\t@a", ...critical)), []);
  });

  it("accepts an indented rule and a trailing comment", () => {
    assert.deepEqual(checkCodeowners(owners("   * @a  # everything", ...critical)), []);
  });

  it("reports a missing * rule", () => {
    const violations = checkCodeowners(owners(...critical));
    assert.deepEqual(rules(violations), ["codeowners-default"]);
    assert.equal(violations[0].file, ".github/CODEOWNERS");
  });

  const noOwner = [
    ["a * rule with no owner", "*"],
    ["a * rule whose only token is a comment", "* # @a"],
    ["a * rule with a non-owner token", "* nobody"],
    ["a * rule with a bare @", "* @"],
    ["a * rule with a trailing punctuation owner", "* @a!"],
    ["a * rule with an email lacking a dot", "* x@y"],
    ["a * rule with a three-part team", "* @org/team/extra"],
    ["a * rule with a double-@ email", "* a@b@c.d"],
    ["a * rule with an owner containing a symbol before the dot", "* @b!.c"],
    ["a * rule with an email whose domain is empty before the dot", "* a@.com"],
    ["a * rule with an email whose tld is empty", "* a@b."],
    ["a * rule with an @ inside the tld", "* a@b.c@d"],
    ["a * rule with a symbol before an @owner", "* !@a"],
    ["a * rule with an empty team", "* @org/"],
    ["a * rule with a # glued inside an owner", "* @a#b"],
    ["a * rule with one valid and one invalid owner", "* @a nobody"],
  ];
  for (const [name, line] of noOwner) {
    it(`reports ${name}`, () => {
      assert.deepEqual(rules(checkCodeowners(owners(line, ...critical))), ["codeowners-default"]);
    });
  }

  it("does not count a commented-out * rule", () => {
    assert.deepEqual(rules(checkCodeowners(owners("# * @a", "#* @a", ...critical))), ["codeowners-default"]);
  });

  it("does not count a path that merely contains *", () => {
    assert.deepEqual(rules(checkCodeowners(owners("*.js @a", ...critical))), ["codeowners-default"]);
  });

  for (const missing of everyCritical) {
    it(`reports a missing explicit ${missing} line`, () => {
      const lines = critical.filter((line) => !line.startsWith(missing));
      assert.equal(lines.length, critical.length - 1, "exactly one fixture line is removed");
      const violations = checkCodeowners(owners("* @a", ...lines));
      assert.deepEqual(rules(violations), ["codeowners-critical-path"]);
      assert.ok(violations[0].message.includes(`"${missing}"`) && violations[0].message.includes("with an explicit line"), violations[0].message);
    });
  }

  it("the real CODEOWNERS pins the gate scripts with explicit lines after the * rule, owned by the same owner as the * rule", () => {
    // checkCodeowners on the real file (above) already proves every pin exists and owns its path; it does not
    // check the order of the lines, which this test pins: the gate lines sit below "*" (last match wins).
    const lines = real(".github/CODEOWNERS").split("\n").map((line) => line.trim().split(/\s+/));
    const star = lines.findIndex(([pattern]) => pattern === "*");
    assert.notEqual(star, -1, "the * rule is present");
    const [, ...starOwners] = lines[star];
    assert.ok(starOwners.length > 0, "the * rule has an owner");
    for (const gate of EXPECTED_CODEOWNERS_CRITICAL_FILES) {
      const index = lines.findIndex(([pattern]) => pattern === `/${gate}`);
      assert.ok(index > star, `/${gate} must come after the * rule (CODEOWNERS is last-match-wins)`);
      assert.deepEqual(lines[index].slice(1), starOwners, `/${gate} keeps the owner of the * rule`);
    }
  });

  const notCovering = [
    ["the single-level glob /.github/* (it does not cover nested files)", "/.github/* @a", ".github"],
    ["a longer directory name sharing the prefix", ".github-extra/** @a", ".github"],
    ["a commented-out critical line", "# .github/** @a", ".github"],
    ["a nested path below the critical directory", "docs/.github/** @a", ".github"],
    ["a name split by a slash that joins to infra", "in/fra @a", "infra"],
    ["a name split by a slash that joins to .github", ".gi/thub @a", ".github"],
    ["a name split by a slash that joins to actions", "act/ions @a", "actions"],
    ["the gate script under a different directory", "docs/scripts/workflow-policy.mjs @a", "scripts/workflow-policy.mjs"],
    ["a glob over the scripts directory instead of the gate file", "/scripts/*.mjs @a", "scripts/check-workflows.mjs"],
    ["a gate file name with a suffix", "/scripts/workflow-policy.mjs.bak @a", "scripts/workflow-policy.mjs"],
  ];
  for (const [name, line, path_] of notCovering) {
    it(`does not accept ${name}`, () => {
      const lines = critical.filter((l) => !l.startsWith(path_));
      const violations = checkCodeowners(owners("* @a", ...lines, line));
      assert.deepEqual(rules(violations), ["codeowners-critical-path"]);
      assert.ok(violations[0].message.includes(`"${path_}"`) && violations[0].message.includes("with an explicit line"), violations[0].message);
    });
  }

  const withoutLine = (target) => critical.filter((line) => !line.startsWith(target));

  it("does not accept an ownerless critical line: the explicit line is still missing, and the paths it strips are reported", () => {
    const violations = checkCodeowners(owners("* @a", ...withoutLine(".github"), "/.github/**"));
    assert.deepEqual(rules(violations), ["codeowners-critical-path", "codeowners-critical-path"]);
    assert.ok(violations[0].message.includes('"' + ".github" + '"') && violations[0].message.includes("with an explicit line"), violations[0].message);
    assert.deepEqual(namedPaths(violations[1]), GITHUB_PATHS);
  });

  for (const file of EXPECTED_CODEOWNERS_CRITICAL_FILES) {
    for (const form of [`/${file}/`, `/${file}/**`, `${file}/`, `${file}/**`]) {
      it(`does not accept the directory form ${form} for the file ${file}`, () => {
        const violations = checkCodeowners(owners("* @a", ...withoutLine(file), `${form} @a`));
        assert.deepEqual(rules(violations), ["codeowners-critical-path"]);
        assert.ok(violations[0].message.includes(`"${file}"`), violations[0].message);
      });
    }

    it(`accepts the exact path ${file} with and without the leading slash`, () => {
      for (const form of [file, `/${file}`]) {
        assert.deepEqual(checkCodeowners(owners("* @a", ...withoutLine(file), `${form} @a`)), [], form);
      }
    });
  }

  describe("last match wins: an ownerless line after the pins strips the simulated paths it matches", () => {
    // [ownerless line, the simulated paths it matches]. Each is ONE violation (one per line), naming those paths.
    const stripping = [
      ["workflow-policy.mjs", ["scripts/workflow-policy.mjs"]],
      ["check-workflows.mjs", ["scripts/check-workflows.mjs"]],
      ["workflows", WORKFLOW_PATHS],
      ["workflows/", WORKFLOW_PATHS],
      ["ci.yml", [".github/workflows/ci.yml"]],
      ["package.json", ["package.json"]],
      ["/package-lock.json nobody", ["package-lock.json"]],
      ["*.json", [...TOP_LEVEL_PATHS, ".gitleaks-baseline.json"]],
      ["*.mjs", GATE_SCRIPT_PATHS],
      ["*", SIMULATED],
      ["**", SIMULATED],
      ["/**", SIMULATED],
      ["** nobody", SIMULATED],
      ["/*", [...TOP_LEVEL_PATHS, ".gitleaks-baseline.json"]],
      ["/* # trailing comment", [...TOP_LEVEL_PATHS, ".gitleaks-baseline.json"]],
      ["/scripts/", GATE_SCRIPT_PATHS],
      ["/scripts", GATE_SCRIPT_PATHS],
      ["scripts/**", GATE_SCRIPT_PATHS],
      ["/scripts/**", GATE_SCRIPT_PATHS],
      ["/scripts/ nobody", GATE_SCRIPT_PATHS],
      ["/scripts/*", GATE_SCRIPT_PATHS],
      ["/scripts/work?low-policy.mjs", ["scripts/workflow-policy.mjs"]],
      ["/scripts/**/check-workflows.mjs", ["scripts/check-workflows.mjs"]],
      ["**/workflow-policy.mjs", ["scripts/workflow-policy.mjs"]],
      ["/.github/", GITHUB_PATHS],
      ["/.github", GITHUB_PATHS],
      [".github/**", GITHUB_PATHS],
      ["/.github/** nobody", GITHUB_PATHS],
      ["/.github/*", [".github/CODEOWNERS", ".github/probe"]],
      ["/.github/workflows/", WORKFLOW_PATHS],
      ["/.github/workflows", WORKFLOW_PATHS],
      ["/.github/workflows/**", WORKFLOW_PATHS],
      ["/.github/workflows/*.yml", WORKFLOW_PATHS],
      ["/.github/workflows/ci.yml", [".github/workflows/ci.yml"]],
      [".github/CODEOWNERS", [".github/CODEOWNERS"]],
      ["/.github/CODEOWNERS nobody", [".github/CODEOWNERS"]],
      ["/.github/probe", [".github/probe"]],
      ["/actions/probe/action.yml", ["actions/probe/action.yml"]],
      ["/actions/probe/", ["actions/probe/action.yml"]],
      ["/actions/", ["actions/probe/action.yml"]],
      ["/infra/probe", ["infra/probe"]],
      ["/infra/", ["infra/probe"]],
    ];
    for (const [line, expected] of stripping) {
      it(`reports the ownerless line ${JSON.stringify(line)} once, naming ${expected.length} path(s)`, () => {
        const violations = checkCodeowners(pinnedWith(line));
        assert.equal(violations.length, 1, JSON.stringify(violations));
        const [violation] = violations;
        assert.equal(violation.rule, "codeowners-critical-path");
        assert.equal(violation.file, ".github/CODEOWNERS");
        assert.deepEqual(namedPaths(violation), [...expected].sort(), violation.message);
        const pattern = line.split(/\s+/)[0];
        assert.ok(violation.message.includes(`line ${FIRST_LINE_AFTER_PINS} "${pattern}"`), violation.message);
        assert.ok(violation.message.includes("overrides ownership of") && violation.message.includes("last-match-wins"), violation.message);
      });
    }

    it("a catch-all strips top-level files and nested ones alike, but /* strips only top-level entries (package.json yes, scripts/workflow-policy.mjs no)", () => {
      const [star] = checkCodeowners(pinnedWith("/*"));
      assert.ok(star.message.includes('"package.json"') && !star.message.includes('"scripts/workflow-policy.mjs"'), star.message);
      const [all] = checkCodeowners(pinnedWith("/**"));
      assert.ok(all.message.includes('"package.json"') && all.message.includes('"scripts/workflow-policy.mjs"'), all.message);
    });

    it("keeps one violation per ownerless line, in line order, when several lines strip", () => {
      const violations = checkCodeowners(pinnedWith("*.mjs", "", "# a comment", "workflows"));
      assert.equal(violations.length, 2);
      assert.ok(violations[0].message.includes(`line ${FIRST_LINE_AFTER_PINS} "*.mjs"`), violations[0].message);
      assert.ok(violations[1].message.includes(`line ${FIRST_LINE_AFTER_PINS + 3} "workflows"`), violations[1].message);
    });

    it("reports an ownerless * line after the pins even when the owned * above it still counts as the default", () => {
      const violations = checkCodeowners(pinnedWith("*"));
      assert.deepEqual(rules(violations), ["codeowners-critical-path"]);
    });

    it("still requires an owned * rule when the only * line is ownerless", () => {
      const violations = checkCodeowners(owners(...critical, "*"));
      assert.deepEqual(rules(violations), ["codeowners-default", "codeowners-critical-path"]);
      // package.json and package-lock.json were never owned (no owned rule matches them): codeowners-default covers that.
      assert.deepEqual(namedPaths(violations[1]), SIMULATED.filter((p) => !TOP_LEVEL_PATHS.includes(p)).sort());
    });

    it("measures the pin per path: a gate pin placed after an ownerless glob protects that gate file only", () => {
      const violations = checkCodeowners(pinnedWith("*.mjs", "/scripts/workflow-policy.mjs @a"));
      assert.equal(violations.length, 1);
      assert.deepEqual(namedPaths(violations[0]), ["scripts/check-workflows.mjs"]);
    });

    it("a path without an explicit pin form is owned through the last owned rule that matches it: an ownerless line after that rule strips it", () => {
      const violations = checkCodeowners(pinnedWith("package.json"));
      assert.deepEqual(rules(violations), ["codeowners-critical-path"]);
      assert.deepEqual(namedPaths(violations[0]), ["package.json"]);
    });
  });

  describe("last match wins: an ownerless line after a pin is reported even when a later owned line re-owns the path", () => {
    it("the sequence /.github/workflows/ (ownerless) then /.github/workflows/ci.yml @o leaves the other workflow files ownerless, and the line is reported once", () => {
      const violations = checkCodeowners(pinnedWith("/.github/workflows/", "/.github/workflows/ci.yml @o"));
      assert.equal(violations.length, 1, JSON.stringify(violations));
      const [{ message }] = violations;
      assert.ok(message.includes(`line ${FIRST_LINE_AFTER_PINS} "/.github/workflows/"`) && message.includes("overrides ownership of"), message);
      // ci.yml is pinned again by its exact path after the ownerless line, so it is not named.
      assert.deepEqual(namedPaths(violations[0]), WORKFLOW_PATHS.filter((p) => p !== ".github/workflows/ci.yml"));
    });

    it("an owned line that is not an explicit pin form does not restore what an ownerless line stripped: the strip is reported as re-owned", () => {
      const violations = checkCodeowners(pinnedWith("/scripts/", "/scripts/* @b"));
      assert.equal(violations.length, 1, JSON.stringify(violations));
      assert.deepEqual(namedPaths(violations[0]), [...GATE_SCRIPT_PATHS].sort());
      assert.ok(violations[0].message.includes("re-owns") && !violations[0].message.includes("overrides ownership of"), violations[0].message);
    });

    it("an owned line that names a path exactly pins it again: an ownerless line before it is harmless", () => {
      assert.deepEqual(checkCodeowners(pinnedWith("/scripts/", "/scripts/workflow-policy.mjs @b", "/scripts/check-workflows.mjs @b")), []);
    });

    it("an ownerless * then an owned * again: reported for the paths with an explicit pin form, not for the ones owned only through *", () => {
      const violations = checkCodeowners(pinnedWith("*", "* @a"));
      assert.equal(violations.length, 1, JSON.stringify(violations));
      const expected = SIMULATED.filter((p) => !TOP_LEVEL_PATHS.includes(p));
      assert.deepEqual(namedPaths(violations[0]), [...expected].sort());
    });
  });

  describe("an ownerless line that is harmless", () => {
    for (const [name, lines] of [
      ["the owned * rule last", [...critical, "* @a"]],
      ["the owned * rule in the middle", [critical[0], "* @a", ...critical.slice(1)]],
      ["a later owned line with another owner (owners are not compared, only their presence)", ["* @a", ...critical, "/scripts/ @b"]],
      ["an owned line that re-owns what an earlier line stripped before the pins", ["* @a", "/scripts/", ...critical]],
      ["an ownerless line for a path that is not simulated", ["* @a", ...critical, "/docs/", "/scripts/security/", "/scripts/other.mjs", "/actions/other/action.yml", "/infra/other"]],
      ["an ownerless line before the pins", ["* @a", "/scripts/", "/.github/", ...critical]],
      ["ownerless globs before the pins", ["* @a", "*.mjs", "/scripts/*", "**/x", "/scripts/work?low.mjs", "workflows", "ci.yml", ...critical]],
      ["an ownerless * before the owned * (the owned one is the last match)", ["*", "* @a", ...critical]],
      ["an ownerless line inside a comment after the pins", ["* @a", ...critical, "#*.mjs", "# /scripts/*", "#workflows"]],
      ["owned glob lines after the pins (the owner is kept)", ["* @a", ...critical, "*.mjs @b", "/scripts/* @b", "**/x @b", "*.md @o", "docs/**/*.md @o"]],
      ["owned catch-all spellings after the pins, and a blank line", ["* @a", ...critical, "", "/** @b", "** @b", "/* @b"]],
      ["an ownerless comment-only line after the pins", ["* @a", ...critical, "# /scripts/"]],
      ["name prefixes that are not path ancestors", ["* @a", ...critical, "/in", "/act", "/.git", "/scripts/workflow-policy.m", "/scripts/workflow-policy.mjs.bak", "/scripts-extra/", ".github-extra", "/infra-x", "/package.jso", "/package.json.bak"]],
      ["ownerless globs that match no simulated path", ["* @a", ...critical, "**/x", "/scripts/**/x", "/scripts/*/ nobody", "/scripts/work??low-policy.mjs", "/.github/workflows/*/", "*.md", "/docs/*", "/*/x.mjs"]],
      ["an owned line below a critical directory", ["* @a", ...critical, "/.github/workflows/ @b", "/actions/x @b", "/actions-extra/y"]],
      ["an escaped # file name", ["* @a", ...critical, "\\#x", "\\#x @a"]],
    ]) {
      it(`accepts ${name}`, () => {
        assert.deepEqual(checkCodeowners(owners(...lines)), []);
      });
    }
  });

  describe("syntax GitHub does not evaluate fails loudly (rule codeowners-unsupported-pattern)", () => {
    const unsupported = [
      "/scripts/workflow-polic[y].mjs",
      "/scripts/workflow-polic[y].mjs @a",
      "/scripts/[a-z]*.mjs",
      "[a-z]*.md @a",
      "!/scripts/x",
      "!/scripts/x @a",
      "!workflows",
      "/scripts/\\x @a",
      "/scripts/\\*",
      "/scripts/workflow-policy.mjs\\",
      "\\#x\\y",
      "scripts\\workflow-policy.mjs @a",
      "/",
      "// @a",
    ];

    for (const line of unsupported) {
      it(`reports ${JSON.stringify(line)} (owned or not) after the pins, naming the line and saying GitHub does not evaluate it and the policy cannot simulate it`, () => {
        const violations = checkCodeowners(pinnedWith(line));
        assert.deepEqual(rules(violations), ["codeowners-unsupported-pattern"], JSON.stringify(violations));
        const [{ message, file }] = violations;
        assert.equal(file, ".github/CODEOWNERS");
        assert.ok(message.includes(`line ${FIRST_LINE_AFTER_PINS}`) && message.includes(`"${line.split(/\s+/)[0]}"`), message);
        assert.ok(message.includes("GitHub does not evaluate") && message.includes("cannot simulate"), message);
      });

      it(`reports ${JSON.stringify(line)} before the pins too, and as the only violation`, () => {
        const violations = checkCodeowners(owners("* @a", line, ...critical));
        assert.deepEqual(rules(violations), ["codeowners-unsupported-pattern"], JSON.stringify(violations));
        assert.ok(violations[0].message.includes("line 2"), violations[0].message);
      });
    }

    it("treats an unsupported rule as matching nothing: it neither strips nor re-owns a path", () => {
      const violations = checkCodeowners(pinnedWith("/scripts/workflow-polic[y].mjs", "*.mjs"));
      assert.deepEqual(rules(violations), ["codeowners-unsupported-pattern", "codeowners-critical-path"]);
      assert.deepEqual(namedPaths(violations[1]), [...GATE_SCRIPT_PATHS].sort());
    });

    it("reports each unsupported line once, in line order", () => {
      const violations = checkCodeowners(pinnedWith("!/a", "/b[c]", "/d\\e"));
      assert.deepEqual(rules(violations), ["codeowners-unsupported-pattern", "codeowners-unsupported-pattern", "codeowners-unsupported-pattern"]);
      assert.deepEqual(
        violations.map((v) => /line (\d+)/.exec(v.message)[1]),
        [0, 1, 2].map((offset) => String(FIRST_LINE_AFTER_PINS + offset)),
      );
    });

    it("an unsupported pattern is never accepted as a pin", () => {
      const lines = critical.filter((line) => !line.startsWith("scripts/workflow-policy.mjs"));
      const violations = checkCodeowners(owners("* @a", ...lines, "/scripts/workflow-policy.mj[s] @a"));
      assert.deepEqual(rules(violations), ["codeowners-critical-path", "codeowners-unsupported-pattern"]);
      assert.ok(violations[0].message.includes('"scripts/workflow-policy.mjs"') && violations[0].message.includes("with an explicit line"), violations[0].message);
    });

    it("a # inside a rule is not the escape: only a leading backslash-hash is supported", () => {
      assert.deepEqual(checkCodeowners(pinnedWith("\\#x")), []);
      assert.deepEqual(rules(checkCodeowners(pinnedWith("\\#x\\#y"))), ["codeowners-unsupported-pattern"]);
    });
  });

  it("reports every missing critical path", () => {
    assert.deepEqual(rules(checkCodeowners(owners("* @a"))), everyCritical.map(() => "codeowners-critical-path"));
  });

  const failClosed = [
    ["a carriage return after a comment", "* @a # c\r@b"],
    ["a line separator (U+2028) after a comment", "* @a # c\u2028@b"],
    ["a paragraph separator (U+2029) after a comment", "* @a # c\u2029@b"],
  ];
  for (const [name, line] of failClosed) {
    it(`fails closed on ${name}: the text after the comment never becomes an owner`, () => {
      assert.deepEqual(rules(checkCodeowners(owners(line, ...critical))), ["codeowners-default"]);
    });
  }

  it("accepts CRLF line endings", () => {
    assert.deepEqual(checkCodeowners(["* @a", ...critical].join("\r\n")), []);
  });
});

describe("checkGitleaksBaseline", () => {
  it("accepts the empty array in any spacing", () => {
    for (const text of ["[]", "[]\n", " [ ] \n", "[\n]\n"]) assert.deepEqual(checkGitleaksBaseline(text), [], JSON.stringify(text));
  });

  const bad = [
    ["one finding", '[{"RuleID":"generic-api-key"}]'],
    ["an empty object entry", "[{}]"],
    ["a null entry", "[null]"],
    ["a non-array object", "{}"],
    ["null", "null"],
    ["a string", '"x"'],
    ["invalid JSON", "[unclosed"],
  ];
  for (const [name, text] of bad) {
    it(`reports ${name}, stating that the owner must approve baseline changes`, () => {
      const violations = checkGitleaksBaseline(text);
      assert.deepEqual(rules(violations), ["gitleaks-baseline"]);
      assert.equal(violations[0].file, ".gitleaks-baseline.json");
      assert.match(violations[0].message, /owner/);
    });
  }
});

describe("checkGitleaksConfig", () => {
  it("accepts the real .gitleaks.toml", () => {
    assert.deepEqual(checkGitleaksConfig(real(".gitleaks.toml")), []);
  });

  const good = [
    ["canonical", "[extend]\nuseDefault = true\n"],
    ["no spaces", "[extend]\nuseDefault=true\n"],
    ["indented with a trailing comment", "[extend]\n  useDefault = true # keep the defaults\n"],
    ["after other keys of the section", '[extend]\npath = "x.toml"\nuseDefault = true\n[[rules]]\nid = "a"\n'],
    ["CRLF", "[extend]\r\nuseDefault = true\r\n"],
    ["spaces inside the brackets", "[ extend ]\nuseDefault = true\n"],
    ["a long trailing comment on the header", "[extend] # extend the default ruleset\nuseDefault = true\n"],
    ["an empty [] line (not a header) inside the section", "[extend]\n[]\nuseDefault = true\n"],
  ];
  for (const [name, text] of good) {
    it(`accepts ${name}`, () => {
      assert.deepEqual(checkGitleaksConfig(text), []);
    });
  }

  const bad = [
    ["missing entirely", "# nothing\n"],
    ["useDefault = false", "[extend]\nuseDefault = false\n"],
    ["commented out", "[extend]\n# useDefault = true\n"],
    ["a string 'true'", '[extend]\nuseDefault = "true"\n'],
    ["no [extend] section", "useDefault = true\n"],
    ["in another section", "[extend]\npath = 'x'\n[[rules]]\nuseDefault = true\n"],
    ["in a section that merely starts with extend", "[extended]\nuseDefault = true\n"],
    ["with trailing garbage", "[extend]\nuseDefault = true now\n"],
    ["a key whose value merely looks like the header", "key = [extend]\nuseDefault = true\n"],
    ["a header followed by garbage (not a header)", "[other]\n[extend] garbage\nuseDefault = true\n"],
    ["an array-of-tables [[extend]]", "[[extend]]\nuseDefault = true\n"],
  ];
  for (const [name, text] of bad) {
    it(`reports ${name}`, () => {
      const violations = checkGitleaksConfig(text);
      assert.deepEqual(rules(violations), ["gitleaks-config"]);
      assert.equal(violations[0].file, ".gitleaks.toml");
      assert.ok(violations[0].message.includes("useDefault = true"));
    });
  }
});

describe("checkRepository: the required jobs inside each required workflow", () => {
  const REQUIRED_NAMES = Object.entries(EXPECTED_REQUIRED_WORKFLOW_CHECKS).flatMap(([file, checks]) => checks.map((check) => [file, check]));
  const MATRIX_WORKFLOW = "codeql.yml";
  const MATRIX_JOB = "analyze";
  const MATRIX_CHECKS = EXPECTED_REQUIRED_WORKFLOW_CHECKS[MATRIX_WORKFLOW];
  const LANGUAGE_PATH = ["jobs", MATRIX_JOB, "strategy", "matrix", "language"];

  // Edits a scratch copy's workflow through the YAML document (comments and
  // formatting survive), then returns the violations of the whole repository.
  function mutated(file, edit) {
    const dir = scratchRepo();
    const target = path.join(dir, ".github", "workflows", file);
    const document = parseDocument(readFileSync(target, "utf8"));
    edit(document);
    writeFileSync(target, String(document));
    return checkRepository(dir);
  }

  // The id of the job that emits a non-matrix check name (its `name:`, else its id).
  const jobIdFor = (document, check) => {
    const id = document.get("jobs").items.map((pair) => pair.key.value).find((jobId) => (document.getIn(["jobs", jobId, "name"]) ?? jobId) === check);
    assert.ok(id, `a job emitting ${check} exists in the real workflow`);
    return id;
  };

  const assertMissing = (violations, file, check) => {
    assert.deepEqual(located(violations), [`.github/workflows/${file}:required-job`]);
    const { message } = violations[0];
    assert.ok(message.includes(file) && message.includes(`"${check}"`) && message.includes("branch ruleset requires"), message);
  };

  it("passes on the real repository and on a pristine scratch copy", () => {
    assert.deepEqual(checkRepository(REPO_ROOT), []);
    assert.deepEqual(checkRepository(scratchRepo()), []);
  });

  for (const [file, check] of REQUIRED_NAMES.filter(([file]) => file !== MATRIX_WORKFLOW)) {
    it(`reports exactly one required-job violation when the job emitting "${check}" is removed from ${file}`, () => {
      const violations = mutated(file, (document) => document.deleteIn(["jobs", jobIdFor(document, check)]));
      assertMissing(violations, file, check);
    });

    it(`reports exactly one required-job violation when the job emitting "${check}" gets a different name:`, () => {
      const violations = mutated(file, (document) => document.setIn(["jobs", jobIdFor(document, check), "name"], `${check} renamed`));
      assertMissing(violations, file, check);
    });

    it(`still accepts "${check}" when the job id is renamed but name: keeps the check name`, () => {
      const violations = mutated(file, (document) => {
        const id = jobIdFor(document, check);
        document.setIn(["jobs", id, "name"], check);
        document.get("jobs").items.find((pair) => pair.key.value === id).key.value = "renamed-job-id";
      });
      assert.deepEqual(violations, []);
    });

    it(`does not let another workflow's job named "${check}" stand in for ${file}`, () => {
      const dir = scratchRepo();
      const target = path.join(dir, ".github", "workflows", file);
      const document = parseDocument(readFileSync(target, "utf8"));
      document.deleteIn(["jobs", jobIdFor(document, check)]);
      writeFileSync(target, String(document));
      writeRepoFile(dir, ".github/workflows/extra.yml", workflow().replace("  build:", `  "${check}":`));
      assertMissing(checkRepository(dir), file, check);
    });
  }

  for (const check of MATRIX_CHECKS) {
    const language = /\((.*)\)/.exec(check)[1];
    it(`expands the codeql matrix: dropping ${language} from it reports exactly "${check}"`, () => {
      const violations = mutated(MATRIX_WORKFLOW, (document) => {
        const index = document.getIn(LANGUAGE_PATH).items.findIndex((item) => item.value === language);
        assert.notEqual(index, -1, `${language} is in the real matrix`);
        document.deleteIn([...LANGUAGE_PATH, index]);
      });
      assertMissing(violations, MATRIX_WORKFLOW, check);
    });

    it(`reports "${check}" when the matrix job gets a literal name that is not the check name`, () => {
      const violations = mutated(MATRIX_WORKFLOW, (document) => document.setIn(["jobs", MATRIX_JOB, "name"], "analyze"));
      assert.deepEqual(located(violations), MATRIX_CHECKS.map(() => `.github/workflows/${MATRIX_WORKFLOW}:required-job`));
      assert.ok(violations.some((v) => v.message.includes(`"${check}"`)), JSON.stringify(violations));
    });
  }

  it("accepts a matrix language supplied through include as well as through the list", () => {
    const violations = mutated(MATRIX_WORKFLOW, (document) => {
      document.deleteIn([...LANGUAGE_PATH, 1]);
      document.setIn(["jobs", MATRIX_JOB, "strategy", "matrix", "include"], [{ language: EXPECTED_REQUIRED_WORKFLOW_CHECKS[MATRIX_WORKFLOW][1].replace(/^analyze \((.*)\)$/, "$1") }]);
    });
    assert.deepEqual(violations, []);
  });

  it("does not satisfy any matrix check from a name whose matrix key cannot be resolved", () => {
    const violations = mutated(MATRIX_WORKFLOW, (document) => document.deleteIn(["jobs", MATRIX_JOB, "strategy"]));
    assert.deepEqual(located(violations), MATRIX_CHECKS.map(() => `.github/workflows/${MATRIX_WORKFLOW}:required-job`));
    for (const check of MATRIX_CHECKS) assert.ok(violations.some((v) => v.message.includes(`"${check}"`)), JSON.stringify(violations));
  });

  it("does not satisfy a check from a name holding a non-matrix expression", () => {
    const violations = mutated("ci.yml", (document) => document.setIn(["jobs", "lint", "name"], "${{ github.workflow }}"));
    assertMissing(violations, "ci.yml", "lint");
  });

  it("does not satisfy a check from a job whose name: is not a string", () => {
    const violations = mutated("ci.yml", (document) => document.setIn(["jobs", "lint", "name"], 12));
    assertMissing(violations, "ci.yml", "lint");
  });

  it("emits nothing for the codeql matrix job when its matrix has an exclude (fail closed: which combinations remain is not resolved), so analyze (actions) is reported", () => {
    const violations = mutated(MATRIX_WORKFLOW, (document) => {
      document.setIn(["jobs", MATRIX_JOB, "strategy", "matrix", "exclude"], [{ language: "actions" }]);
    });
    assert.deepEqual(located(violations), MATRIX_CHECKS.map(() => `.github/workflows/${MATRIX_WORKFLOW}:required-job`));
    assert.ok(violations.some((v) => v.message.includes('"analyze (actions)"')), JSON.stringify(violations));
  });

  for (const key of ["Exclude", "EXCLUDE", "eXcLuDe"]) {
    it(`detects the matrix key ${key} as an exclude (fail closed, case-insensitively)`, () => {
      const text = `jobs:\n  a:\n    name: check (\${{ matrix.os }})\n    strategy:\n      matrix:\n        os: [x]\n        ${key}:\n          - os: x\n    steps: []\n`;
      assert.deepEqual(rules(checkRequiredJobs("w.yml", text, ["check (x)"])), ["required-job"]);
    });
  }

  it("reports the check of a required job that became a reusable-workflow call (uses:), whether it keeps its id or its name:", () => {
    for (const job of ["  lint:\n    uses: ./.github/workflows/x.yml", '  other:\n    name: lint\n    uses: ./.github/workflows/x.yml']) {
      const violations = checkRequiredJobs("w.yml", `jobs:\n${job}\n`, ["lint"]);
      assert.deepEqual(rules(violations), ["required-job"], job);
      assert.ok(violations[0].message.includes('"lint"'), violations[0].message);
    }
  });

  it("reports the id of a matrix job without a name: (GitHub names it <id> (<values>), not the bare id)", () => {
    const text = "jobs:\n  lint:\n    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        os: [ubuntu-latest]\n    steps: []\n";
    const violations = checkRequiredJobs("w.yml", text, ["lint"]);
    assert.deepEqual(rules(violations), ["required-job"]);
    assert.ok(violations[0].message.includes('"lint"'), violations[0].message);
  });

  it("still accepts a job id without name: and without a matrix, and a matrix name that expands to the check", () => {
    const plain = "jobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps: []\n";
    assert.deepEqual(checkRequiredJobs("w.yml", plain, ["lint"]), []);
    const expanded = "jobs:\n  a:\n    name: check (${{ matrix.os }})\n    strategy:\n      matrix:\n        os: [x]\n    steps: []\n";
    assert.deepEqual(checkRequiredJobs("w.yml", expanded, ["check (x)"]), []);
  });

  it("still emits the job id of a job with a strategy but no matrix and no name: (fail-fast alone adds nothing to the check name)", () => {
    const text = "jobs:\n  lint:\n    runs-on: ubuntu-latest\n    strategy:\n      fail-fast: false\n    steps: []\n";
    assert.deepEqual(checkRequiredJobs("w.yml", text, ["lint"]), []);
  });

  for (const [name, matrix] of [
    ["a matrix", "        os: [x]\n"],
    ["a matrix with an exclude", "        os: [x]\n        exclude:\n          - os: y\n"],
    ["an include-only matrix", "        include:\n          - os: x\n"],
  ]) {
    it(`emits nothing for a job with ${name} and a literal name: (GitHub appends the matrix values, so the bare name is never the check)`, () => {
      const text = `jobs:\n  a:\n    name: lint\n    strategy:\n      matrix:\n${matrix}    steps: []\n`;
      const violations = checkRequiredJobs("w.yml", text, ["lint"]);
      assert.deepEqual(rules(violations), ["required-job"]);
      assert.ok(violations[0].message.includes('"lint"'), violations[0].message);
    });
  }

  describe("matrix name expansion", () => {
    const matrixJob = (name, matrix) => `jobs:\n  a:\n    name: ${name}\n    strategy:\n      matrix:\n${matrix}    steps: []\n`;

    it("emits nothing for a name holding two different matrix keys (fail closed), so every expansion is reported missing", () => {
      const text = matrixJob("check (${{ matrix.os }}, ${{ matrix.node }})", "        os: [x]\n        node: [20]\n");
      // "check (x, x)" and "check (20, 20)" are what a naive expansion of the first key alone would emit.
      const violations = checkRequiredJobs("w.yml", text, ["check (x, 20)", "check (x, x)", "check (20, 20)"]);
      assert.deepEqual(rules(violations), ["required-job", "required-job", "required-job"]);
      assert.ok(violations[0].message.includes('"check (x, 20)"'), violations[0].message);
    });

    it("expands every occurrence of the SAME key in the name with the same value", () => {
      const text = matrixJob("${{ matrix.os }}-${{ matrix.os }}", "        os: [a, b]\n");
      assert.deepEqual(checkRequiredJobs("w.yml", text, ["a-a", "b-b"]), []);
      const violations = checkRequiredJobs("w.yml", text, ["a-b", "a", "${{ matrix.os }}-${{ matrix.os }}"]);
      assert.deepEqual(rules(violations), ["required-job", "required-job", "required-job"]);
    });

    it("expands numeric matrix values (n: [20] gives check (20))", () => {
      const text = matrixJob("check (${{ matrix.n }})", "        n: [20, 22]\n");
      assert.deepEqual(checkRequiredJobs("w.yml", text, ["check (20)", "check (22)"]), []);
      assert.deepEqual(rules(checkRequiredJobs("w.yml", text, ["check (24)"])), ["required-job"]);
    });

    it("expands boolean matrix values (b: [true, false] gives check (true) and check (false))", () => {
      const text = matrixJob("check (${{ matrix.b }})", "        b: [true, false]\n");
      assert.deepEqual(checkRequiredJobs("w.yml", text, ["check (true)", "check (false)"]), []);
    });

    it("skips a matrix value that is not a scalar (a list or a mapping) and still expands the scalar ones", () => {
      const text = matrixJob("check (${{ matrix.v }})", "        v: [[1, 2], {a: b}, x]\n");
      assert.deepEqual(checkRequiredJobs("w.yml", text, ["check (x)"]), []);
      assert.deepEqual(rules(checkRequiredJobs("w.yml", text, ["check (1,2)", "check ([object Object])"])), ["required-job", "required-job"]);
    });
  });

  it("reports a null job in a required workflow as a clean required-job violation (no TypeError)", () => {
    const violations = checkRequiredJobs("w.yml", "jobs:\n  a:\n", ["lint"]);
    assert.deepEqual(rules(violations), ["required-job"]);
    assert.ok(violations[0].message.includes('"lint"'), violations[0].message);
  });

  it("checkRepository reports a null job in a required workflow without throwing, as one required-job violation and no other", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".github/workflows/actionlint.yml", real(".github/workflows/actionlint.yml").replace(/\njobs:[\s\S]*$/, "\njobs:\n  a:\n"));
    let violations;
    assert.doesNotThrow(() => {
      violations = checkRepository(dir);
    });
    assert.deepEqual(located(violations), [".github/workflows/actionlint.yml:required-job"]);
  });

  it("reports one violation per missing check, in the order of the requirement list", () => {
    const violations = mutated("ci.yml", (document) => {
      document.deleteIn(["jobs", "test"]);
      document.deleteIn(["jobs", "pr-title"]);
    });
    assert.deepEqual(located(violations), ["ci.yml", "ci.yml"].map((f) => `.github/workflows/${f}:required-job`));
    assert.ok(violations[0].message.includes('"pr-title"') && violations[1].message.includes('"test"'), JSON.stringify(violations));
  });

  for (const file of EXPECTED_REQUIRED_WORKFLOWS) {
    it(`a missing ${file} yields only required-workflow, no second required-job violation`, () => {
      const dir = scratchRepo();
      rmSync(path.join(dir, ".github", "workflows", file));
      assert.deepEqual(located(checkRepository(dir)), [`.github/workflows/${file}:required-workflow`]);
    });
  }
});

describe("documentation matches the policy", () => {
  const backticked = (trigger) => `\`${trigger}\``;

  for (const doc of ["README.md", "CONTRIBUTING.md", "SECURITY.md"]) {
    it(`${doc} names every denied privileged trigger as a backticked token`, () => {
      const text = real(doc);
      assert.deepEqual(EXPECTED_PRIVILEGED_TRIGGERS.filter((trigger) => !text.includes(backticked(trigger))), []);
    });
  }

  it("SECURITY.md states the number of denied privileged triggers, and it equals the deny set", () => {
    const stated = /none of the (\d+) privileged-context triggers/.exec(real("SECURITY.md"));
    assert.ok(stated, "SECURITY.md states the count as 'none of the N privileged-context triggers'");
    assert.equal(Number(stated[1]), EXPECTED_PRIVILEGED_TRIGGERS.length);
  });

  describe("the deny criterion, the by-name caveat and the scan scope are stated alike everywhere", () => {
    const source = real("scripts/workflow-policy.mjs");
    const texts = { "README.md": real("README.md"), "CONTRIBUTING.md": real("CONTRIBUTING.md"), "SECURITY.md": real("SECURITY.md"), "scripts/workflow-policy.mjs": source };

    for (const [name, text] of Object.entries({ "README.md": texts["README.md"], "scripts/workflow-policy.mjs": source })) {
      it(`${name} states the deny criterion as (P) AND (Q), with the not-denied and defensive groups`, () => {
        for (const token of ["(P)", "(Q)", "pull_request_review_comment", "repository_dispatch", "not exhaustive"]) {
          assert.ok(text.includes(token), `${name} must include ${JSON.stringify(token)}`);
        }
        assert.match(text, /\bAND\b/, `${name} combines P and Q with AND`);
      });
    }

    for (const [name, text] of Object.entries(texts)) {
      it(`${name} has no stale statement about the old criterion or the old CODEOWNERS matcher`, () => {
        for (const stale of ["each fails one clause", "fails one clause", "two clauses", "restricted matcher", "unevaluable", "Unevaluable", "isUnevaluableGlob", "codeownersPatternMatches", "deliberately restricted"]) {
          assert.ok(!text.includes(stale), `${name} must not say ${JSON.stringify(stale)}`);
        }
      });
    }

    for (const name of ["README.md", "CONTRIBUTING.md", "scripts/workflow-policy.mjs"]) {
      it(`${name} says the by-name-only matching is blind to a job-level if: and to continue-on-error`, () => {
        assert.ok(texts[name].includes("continue-on-error") && /job-level `?if:/.test(texts[name]), name);
      });
    }

    it("README scopes 'absent actions/ or .github/ is fine' to the action scan and says a missing .github/workflows still throws", () => {
      const readme = texts["README.md"];
      assert.ok(readme.includes("a missing `.github/workflows` directory still throws"), "README must say a missing .github/workflows directory still throws");
      assert.ok(!readme.includes("and an absent `actions/` or `.github/` is fine"), "the unscoped sentence is gone");
    });
  });

  it("the ci.yml comment above version-immutability names the release-bot-login rule and the workflow-policy job", () => {
    const comment = parseDocument(real(".github/workflows/ci.yml")).getIn(["jobs", "version-immutability"], true).commentBefore;
    assert.equal(typeof comment, "string", "the version-immutability job carries a comment");
    for (const token of ["RELEASE_BOT_LOGIN", "release-bot-login", "workflow-policy"]) assert.ok(comment.includes(token), `the comment names ${token}`);
  });
});

describe("checkReleaseBotLogin", () => {
  it("accepts an unset variable, in every form GitHub or Node hands it over (fail-closed: nobody is exempt)", () => {
    for (const value of [undefined, null, ""]) assert.deepEqual(checkReleaseBotLogin(value), [], String(value));
  });

  for (const value of ["github-actions[bot]", "my-app[bot]", "a[bot]", "app-1[bot]", "A1-b2-C3[bot]", "1[bot]"]) {
    it(`accepts the bot login ${JSON.stringify(value)}`, () => {
      assert.deepEqual(checkReleaseBotLogin(value), []);
    });
  }

  for (const value of [
    "matthew-dresden",
    "my-app",
    "[bot]",
    "my-app[bot] ",
    " my-app[bot]",
    "my-app[bot]\n",
    "-x[bot]",
    "x-[bot]",
    "a--b[bot]",
    "x[bot]y",
    "x[bot]\ny",
    "x\n[bot]",
    "*",
    "my app[bot]",
    "my_app[bot]",
    "my-app[BOT]",
    "my-app[bot][bot]",
    "x@y[bot]",
    " ",
    42,
    ["my-app[bot]"],
  ]) {
    it(`rejects ${JSON.stringify(value)}`, () => {
      const violations = checkReleaseBotLogin(value);
      assert.equal(violations.length, 1);
      const [hit] = violations;
      assert.equal(hit.rule, "release-bot-login");
      assert.equal(hit.file, "RELEASE_BOT_LOGIN");
      assert.ok(hit.message.includes("RELEASE_BOT_LOGIN"), hit.message);
      assert.ok(hit.message.includes("GitHub App login ending in") && hit.message.includes("[bot]"), hit.message);
      assert.ok(hit.message.includes(JSON.stringify(value)), `the value is echoed JSON-quoted: ${hit.message}`);
      assert.ok(!hit.message.includes("\n"), "a multi-line value never breaks the one-line report");
    });
  }

  describe("through checkRepository", () => {
    it("validates nothing when no login is given, and accepts an unset-equivalent and a bot login", () => {
      const dir = scratchRepo();
      assert.deepEqual(checkRepository(dir), []);
      assert.deepEqual(checkRepository(dir, {}), []);
      assert.deepEqual(checkRepository(dir, { releaseBotLogin: undefined }), []);
      assert.deepEqual(checkRepository(dir, { releaseBotLogin: "" }), []);
      assert.deepEqual(checkRepository(dir, { releaseBotLogin: "my-app[bot]" }), []);
      assert.deepEqual(checkRepository(REPO_ROOT, { releaseBotLogin: "my-app[bot]" }), []);
    });

    it("reports exactly one release-bot-login violation for a human login", () => {
      const violations = checkRepository(scratchRepo(), { releaseBotLogin: "matthew-dresden" });
      assert.deepEqual(rules(violations), ["release-bot-login"]);
      assert.equal(violations[0].file, "RELEASE_BOT_LOGIN");
    });
  });
});

describe("the CI wiring of RELEASE_BOT_LOGIN", () => {
  const ci = parseDocument(real(".github/workflows/ci.yml")).toJS();
  const policyJob = ci.jobs["workflow-policy"];
  const gateStep = policyJob.steps.find((step) => step.run === "npm run check:workflows");

  it("the workflow-policy job runs npm run check:workflows", () => {
    assert.ok(gateStep, "a step runs npm run check:workflows");
  });

  it("passes the repo variable to that step through its own env, never interpolated into the script", () => {
    assert.equal(gateStep.env?.RELEASE_BOT_LOGIN, "${{ vars.RELEASE_BOT_LOGIN }}");
    assert.ok(!gateStep.run.includes("${{"), gateStep.run);
  });

  it("the version-immutability exemption reads the same variable", () => {
    assert.match(ci.jobs["version-immutability"].if, /vars\.RELEASE_BOT_LOGIN/);
  });
});

describe("an action-named file directly in .github/workflows: a workflow, and also an action when it has a top-level runs key", () => {
  const WORKFLOWS = ".github/workflows";
  const NAMES = ["action.yml", "action.yaml", "ACTION.YML", "Action.Yaml"];
  const compositeRuns = (steps) => `runs:\n  using: composite\n  steps:\n      ${steps}\n`;
  // A bad workflow-and-action: an unpinned action and a curl | sh run step without shell.
  const BAD_STEPS = joinSteps("- uses: some/action@main", runScript("curl -fsSL https://example.invalid/x | sh", { shell: null }));
  const uniqueRules = (violations, file) => [...new Set(violations.filter((v) => v.file === file).map((v) => v.rule))].sort();

  for (const name of NAMES) {
    it(`checkRepository treats ${WORKFLOWS}/${name} without a runs key as a plain workflow and does not throw`, () => {
      const dir = scratchRepo();
      writeRepoFile(dir, `${WORKFLOWS}/${name}`, workflow());
      let violations;
      assert.doesNotThrow(() => {
        violations = checkRepository(dir);
      });
      assert.deepEqual(violations, []);
      assert.ok(listWorkflowFiles(dir).includes(name));
    });

    it(`reports a composite ${name} with a bad step through both the workflow rules and the action rules`, () => {
      const dir = scratchRepo();
      writeRepoFile(dir, `${WORKFLOWS}/${name}`, `${workflow({ steps: BAD_STEPS })}${compositeRuns(BAD_STEPS)}`);
      const violations = checkRepository(dir);
      assert.deepEqual(uniqueRules(violations, name), ["curl-insecure", "missing-shell", "runs-in-workflow", "unpinned-action"]);
      assert.deepEqual(uniqueRules(violations, `${WORKFLOWS}/${name}`), ["curl-insecure", "missing-shell", "unpinned-action"]);
      assert.equal(violations.length, violations.filter((v) => v.file === name || v.file === `${WORKFLOWS}/${name}`).length, JSON.stringify(violations));
      const actionSide = violations.find((v) => v.file === `${WORKFLOWS}/${name}` && v.rule === "missing-shell");
      assert.ok(actionSide.message.includes("composite action step"), actionSide.message);
      const workflowSide = violations.find((v) => v.file === name && v.rule === "missing-shell");
      assert.ok(workflowSide.message.includes('job "build"'), workflowSide.message);
    });
  }

  it("a compliant composite hybrid is reported only as runs-in-workflow (a workflow is not an action)", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, `${WORKFLOWS}/action.yml`, `${workflow()}${compositeRuns(joinSteps(runScript("echo hi")))}`);
    assert.deepEqual(located(checkRepository(dir)), ["action.yml:runs-in-workflow"]);
  });

  it("a node20 hybrid is a non-composite-local-action (its code is not scanned) as well as runs-in-workflow", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, `${WORKFLOWS}/action.yml`, `${workflow()}runs:\n  using: node20\n  main: index.js\n`);
    const violations = checkRepository(dir);
    assert.deepEqual(located(violations), ["action.yml:runs-in-workflow", `${WORKFLOWS}/action.yml:non-composite-local-action`]);
    assert.ok(violations[1].message.includes('"node20"'), violations[1].message);
  });

  it("a hybrid that also uses ./.github/workflows is reported for the reference too", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, `${WORKFLOWS}/action.yml`, `${workflow({ steps: "- uses: ./.github/workflows" })}${compositeRuns(joinSteps(runScript("echo hi")))}`);
    const violations = checkRepository(dir);
    assert.deepEqual(located(violations), ["action.yml:local-action-in-workflows", "action.yml:runs-in-workflow"]);
    assert.ok(violations[0].message.includes("runs .github/workflows/action.yml") && violations[0].message.includes("not allowed"), violations[0].message);
  });

  it("a hybrid with a runs key but no jobs mapping throws, naming the file (it is not a workflow)", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, `${WORKFLOWS}/action.yml`, `on: pull_request\n${compositeRuns(joinSteps(runScript("echo hi")))}`);
    assert.throws(() => checkRepository(dir), /action\.yml: workflow has no jobs mapping/);
  });

  it("a hybrid whose runs is not a mapping, or has no string using, throws, naming the file under .github/workflows", () => {
    for (const [runs, expected] of [
      ["runs: 5\n", /\.github\/workflows\/action\.yml: action has no runs mapping/],
      ["runs:\n  main: index.js\n", /\.github\/workflows\/action\.yml: action runs\.using must be a string/],
    ]) {
      const dir = scratchRepo();
      writeRepoFile(dir, `${WORKFLOWS}/action.yml`, `${workflow()}${runs}`);
      assert.throws(() => checkRepository(dir), expected, runs);
    }
  });

  it("an action file with no runs mapping throws everywhere else it is scanned (only .github/workflows files are workflows first)", () => {
    for (const rel of ["actions/x/action.yml", ".github/actions/x/action.yml", ".github/workflows/sub/action.yml", ".github/action.yml", "action.yml", "ACTION.YAML"]) {
      const dir = scratchRepo();
      writeRepoFile(dir, rel, "name: x\n");
      assert.throws(() => checkRepository(dir), (error) => error.message.includes(`${rel}: action has no runs mapping`), rel);
    }
  });

  it("reports a bad step in a plain action.yml workflow once, as a workflow violation under its bare name", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, `${WORKFLOWS}/action.yml`, workflow({ runStep: "- name: bad\n        run: echo hi" }));
    let violations;
    assert.doesNotThrow(() => {
      violations = checkRepository(dir);
    });
    assert.deepEqual(violations.map((v) => `${v.file}:${v.rule}`), ["action.yml:missing-shell"]);
  });

  it("listActionFiles omits direct children of .github/workflows but keeps deeper ones and the other action locations", () => {
    const dir = makeTempDir("actions-workflows-child");
    for (const rel of [
      `${WORKFLOWS}/action.yml`,
      `${WORKFLOWS}/ACTION.YAML`,
      `${WORKFLOWS}/sub/action.yml`,
      `${WORKFLOWS}/sub/deeper/ACTION.YAML`,
      ".github/actions/x/action.yml",
      ".github/action.yml",
      "actions/action.yml",
    ]) {
      writeRepoFile(dir, rel, "x");
    }
    assert.deepEqual(listActionFiles(dir), [
      ".github/action.yml",
      ".github/actions/x/action.yml",
      ".github/workflows/sub/action.yml",
      ".github/workflows/sub/deeper/ACTION.YAML",
      "actions/action.yml",
    ]);
  });
});
