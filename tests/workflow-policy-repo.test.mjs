// Repository-level rules of scripts/workflow-policy.mjs: the required-file
// lists, dependabot, CODEOWNERS, the gitleaks configuration, composite
// actions, and the checkRepository wiring that ties them together.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  ACTION_SEARCH_ROOTS,
  CODEOWNERS_CRITICAL_PATHS,
  GOVERNANCE_FILES,
  PRIVILEGED_TRIGGERS,
  PRIVILEGED_TRIGGER_ALLOWLIST,
  REQUIRED_DEPENDABOT_ECOSYSTEMS,
  REQUIRED_WORKFLOWS,
  checkCodeowners,
  checkDependabot,
  checkGitleaksBaseline,
  checkGitleaksConfig,
  checkRepository,
  checkWorkflow,
  listActionFiles,
  listWorkflowFiles,
} from "../scripts/workflow-policy.mjs";
import {
  EXPECTED_ACTION_SEARCH_ROOTS,
  EXPECTED_GOVERNANCE_FILES,
  EXPECTED_PRIVILEGED_TRIGGERS,
  EXPECTED_PRIVILEGED_TRIGGER_ALLOWLIST,
  EXPECTED_REQUIRED_WORKFLOWS,
  INLINE_ALLOW_MARKER,
  REPO_ROOT,
  SHA,
  cleanupScratch,
  compositeAction,
  joinSteps,
  makeTempDir,
  runScript,
  scratchRepo,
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

  it("GOVERNANCE_FILES", () => {
    assert.deepEqual([...GOVERNANCE_FILES].sort(), EXPECTED_GOVERNANCE_FILES);
  });

  it("REQUIRED_DEPENDABOT_ECOSYSTEMS", () => {
    assert.deepEqual([...REQUIRED_DEPENDABOT_ECOSYSTEMS].sort(), ["github-actions", "npm"]);
  });

  it("CODEOWNERS_CRITICAL_PATHS", () => {
    assert.deepEqual([...CODEOWNERS_CRITICAL_PATHS].sort(), [".github", "actions", "infra"]);
  });

  it("ACTION_SEARCH_ROOTS", () => {
    assert.deepEqual([...ACTION_SEARCH_ROOTS], EXPECTED_ACTION_SEARCH_ROOTS);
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
    writeRepoFile(dir, ".github/CODEOWNERS", "/.github/** @a\n/infra/** @a\n/actions/** @a\n");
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

describe("checkRepository: composite actions under .github and case-insensitive names", () => {
  const badAction = compositeAction(joinSteps(runScript("echo hi", { shell: null })));
  const goodAction = compositeAction(joinSteps(runScript("echo hi")));
  const located = (violations) => violations.map((v) => `${v.file}:${v.rule}`);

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

  it("skips a non-composite action file under .github", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".github/actions/js/action.yml", "name: js\ndescription: d\nruns:\n  using: node20\n  main: index.js\n");
    assert.deepEqual(checkRepository(dir), []);
  });

  it("throws, naming the file, on an unparseable action under .github", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".github/actions/broken/action.yml", "runs: [unclosed\n");
    assert.throws(() => checkRepository(dir), /\.github\/actions\/broken\/action\.yml/);
  });

  it("reports a bad step in an uppercase-named workflow and lists it", () => {
    const dir = scratchRepo();
    writeRepoFile(dir, ".github/workflows/RELEASE.YML", workflow({ runStep: "- name: bad\n        run: echo hi" }));
    writeRepoFile(dir, ".github/workflows/Deploy.Yaml", workflow());
    assert.deepEqual(located(checkRepository(dir)), ["RELEASE.YML:missing-shell"]);
    assert.deepEqual(listWorkflowFiles(dir), ["Deploy.Yaml", "RELEASE.YML", "actionlint.yml", "ci.yml", "codeql.yml", "security.yml"]);
  });

  it("does not list names that merely contain a workflow extension", () => {
    const dir = scratchRepo();
    for (const name of ["x.yml.bak", "yml", "yaml", "x.YML.bak", "ci.ymll"]) writeRepoFile(dir, `.github/workflows/${name}`, "x");
    assert.deepEqual(listWorkflowFiles(dir), ["actionlint.yml", "ci.yml", "codeql.yml", "security.yml"]);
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
  const critical = [".github/** @a", "infra/** @a", "actions/** @a"];

  it("accepts the real CODEOWNERS", () => {
    assert.deepEqual(checkCodeowners(real(".github/CODEOWNERS")), []);
  });

  it("accepts anchored directory forms", () => {
    assert.deepEqual(checkCodeowners(owners("* @a", "/.github/ @a", "/infra/ @a", "/actions/ @a")), []);
    assert.deepEqual(checkCodeowners(owners("* @a", "/.github/** @a", "/infra/** @a", "/actions/** @a")), []);
    assert.deepEqual(checkCodeowners(owners("* @a", ".github/** @a", "infra/** @a", "actions/** @a")), []);
    assert.deepEqual(checkCodeowners(owners("* @a", ".github @a", "infra @a", "actions @a")), []);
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

  for (const missing of [".github", "infra", "actions"]) {
    it(`reports a missing explicit ${missing} line`, () => {
      const lines = critical.filter((line) => !line.startsWith(missing));
      const violations = checkCodeowners(owners("* @a", ...lines));
      assert.deepEqual(rules(violations), ["codeowners-critical-path"]);
      assert.ok(violations[0].message.includes(`"${missing}"`), violations[0].message);
    });
  }

  const notCovering = [
    ["a critical path with no owner", "/.github/**", ".github"],
    ["the single-level glob /.github/* (it does not cover nested files)", "/.github/* @a", ".github"],
    ["a longer directory name sharing the prefix", ".github-extra/** @a", ".github"],
    ["a commented-out critical line", "# .github/** @a", ".github"],
    ["a nested path below the critical directory", "docs/.github/** @a", ".github"],
    ["a name split by a slash that joins to infra", "in/fra @a", "infra"],
    ["a name split by a slash that joins to .github", ".gi/thub @a", ".github"],
    ["a name split by a slash that joins to actions", "act/ions @a", "actions"],
  ];
  for (const [name, line, path_] of notCovering) {
    it(`does not accept ${name}`, () => {
      const lines = critical.filter((l) => !l.startsWith(path_));
      const violations = checkCodeowners(owners("* @a", ...lines, line));
      assert.deepEqual(rules(violations), ["codeowners-critical-path"]);
      assert.ok(violations[0].message.includes(`"${path_}"`));
    });
  }

  it("reports every missing critical path", () => {
    assert.deepEqual(rules(checkCodeowners(owners("* @a"))), ["codeowners-critical-path", "codeowners-critical-path", "codeowners-critical-path"]);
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
