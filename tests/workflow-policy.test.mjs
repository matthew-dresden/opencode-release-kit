// Policy tests for the repository's own workflows and governance files.
//
// Two layers:
//   1. Positive: every real file under .github/workflows (the file list is
//      discovered, so a new workflow is covered automatically) must satisfy
//      every workflow rule, and the repository-level checks (required files,
//      dependabot, CODEOWNERS) must report nothing.
//   2. Negative: deliberately bad fixtures are fed to the same checker
//      functions and must produce the specific violation. This is what proves
//      each rule can actually fail.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  GOVERNANCE_FILES,
  REQUIRED_WORKFLOWS,
  checkCodeowners,
  checkDependabot,
  checkRepository,
  checkWorkflow,
  listWorkflowFiles,
} from "../scripts/workflow-policy.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const created = [];

after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

// A workflow that satisfies every rule; negative fixtures mutate one aspect.
function goodWorkflow(overrides = {}) {
  const { jobs, trigger = "pull_request:", topPermissions = "permissions: {}", stepExtra = "" } = overrides;
  return `name: fixture
on:
  ${trigger}
${topPermissions}
jobs:
${
  jobs ??
  `  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@${SHA} # v1.2.3
      - name: say
        shell: bash
        run: echo hello
${stepExtra}`
}`;
}

function rulesOf(text, file = "fixture.yml") {
  return checkWorkflow(file, text).map((violation) => violation.rule);
}

describe("positive: the real repository satisfies the policy", () => {
  const files = listWorkflowFiles(repoRoot);

  it("discovers every required workflow file", () => {
    assert.ok(files.length >= REQUIRED_WORKFLOWS.length, `found only ${files.join(", ")}`);
    for (const required of REQUIRED_WORKFLOWS) {
      assert.ok(files.includes(required), `${required} must exist under .github/workflows`);
    }
  });

  for (const file of files) {
    it(`${file} has no workflow-policy violations`, () => {
      const text = readFileSync(path.join(repoRoot, ".github", "workflows", file), "utf8");
      assert.deepEqual(checkWorkflow(file, text), []);
    });
  }

  it("the repository-level checks report nothing", () => {
    assert.deepEqual(checkRepository(repoRoot), []);
  });

  it("dependabot.yml covers github-actions and npm", () => {
    const text = readFileSync(path.join(repoRoot, ".github", "dependabot.yml"), "utf8");
    assert.deepEqual(checkDependabot(text), []);
  });

  it("CODEOWNERS covers * and the critical paths", () => {
    const text = readFileSync(path.join(repoRoot, ".github", "CODEOWNERS"), "utf8");
    assert.deepEqual(checkCodeowners(text), []);
  });

  for (const file of GOVERNANCE_FILES) {
    it(`${file} exists and is non-empty`, () => {
      assert.ok(readFileSync(path.join(repoRoot, file), "utf8").trim().length > 0);
    });
  }
});

describe("negative: the checker rejects bad workflows with the specific rule", () => {
  it("accepts the known-good fixture (guards the fixtures themselves)", () => {
    assert.deepEqual(rulesOf(goodWorkflow()), []);
  });

  const cases = [
    {
      name: "tag-pinned action",
      text: goodWorkflow().replace(`actions/checkout@${SHA} # v1.2.3`, "actions/checkout@v7"),
      rule: "unpinned-action",
      detail: "actions/checkout@v7",
    },
    {
      name: "branch-pinned action",
      text: goodWorkflow().replace(`actions/checkout@${SHA} # v1.2.3`, "actions/checkout@main"),
      rule: "unpinned-action",
      detail: "actions/checkout@main",
    },
    {
      name: "39-hex ref is not a full SHA",
      text: goodWorkflow().replace(SHA, SHA.slice(1)),
      rule: "unpinned-action",
      detail: SHA.slice(1),
    },
    {
      name: "uses without any ref",
      text: goodWorkflow().replace(`actions/checkout@${SHA} # v1.2.3`, "actions/checkout"),
      rule: "unpinned-action",
      detail: "actions/checkout",
    },
    {
      name: "docker image by tag",
      text: goodWorkflow().replace(`actions/checkout@${SHA} # v1.2.3`, "docker://alpine:3.20"),
      rule: "unpinned-action",
      detail: "docker://alpine:3.20",
    },
    {
      name: "SHA pin without a trailing version comment",
      text: goodWorkflow().replace(" # v1.2.3", ""),
      rule: "missing-version-comment",
      detail: "actions/checkout",
    },
    {
      name: "run step without shell",
      text: goodWorkflow().replace("        shell: bash\n", ""),
      rule: "missing-shell",
      detail: "say",
    },
    {
      name: "run step with shell sh",
      text: goodWorkflow().replace("shell: bash", "shell: sh"),
      rule: "missing-shell",
      detail: "say",
    },
    {
      name: "no permissions anywhere",
      text: goodWorkflow({ topPermissions: "" }).replace("    permissions:\n      contents: read\n", ""),
      rule: "missing-permissions",
      detail: "build",
    },
    {
      name: "write permission at workflow top-level",
      text: goodWorkflow({ topPermissions: "permissions:\n  contents: write" }),
      rule: "top-level-write-permission",
      detail: "contents",
    },
    {
      name: "write-all at workflow top-level",
      text: goodWorkflow({ topPermissions: "permissions: write-all" }),
      rule: "top-level-write-permission",
      detail: "write-all",
    },
    {
      name: "github.event expression inside a run script",
      text: goodWorkflow({
        stepExtra: `      - name: unsafe
        shell: bash
        run: echo "\${{ github.event.pull_request.title }}"
`,
      }),
      rule: "event-interpolation-in-run",
      detail: "github.event.pull_request.title",
    },
    {
      name: "github.head_ref inside a run script",
      text: goodWorkflow({
        stepExtra: `      - name: unsafe
        shell: bash
        run: git checkout \${{ github.head_ref }}
`,
      }),
      rule: "event-interpolation-in-run",
      detail: "github.head_ref",
    },
    {
      name: "github.event expression inside a multi-line run script",
      text: goodWorkflow({
        stepExtra: `      - name: unsafe
        shell: bash
        run: |
          set -euo pipefail
          echo "\${{ github.event.head_commit.message }}"
`,
      }),
      rule: "event-interpolation-in-run",
      detail: "github.event.head_commit.message",
    },
    {
      name: "github.event expression inside a github-script body",
      text: goodWorkflow({
        stepExtra: `      - uses: actions/github-script@${SHA} # v7.0.0
        with:
          script: console.log("\${{ github.event.issue.title }}")
`,
      }),
      rule: "event-interpolation-in-run",
      detail: "github.event.issue.title",
    },
    {
      name: "pull_request_target checking out the PR head sha",
      text: goodWorkflow({
        trigger: "pull_request_target:",
        stepExtra: `      - uses: actions/checkout@${SHA} # v1.2.3
        with:
          ref: \${{ github.event.pull_request.head.sha }}
`,
      }),
      rule: "pull-request-target-checkout",
      detail: "github.event.pull_request.head.sha",
    },
    {
      name: "pull_request_target checking out github.head_ref",
      text: goodWorkflow({
        trigger: "pull_request_target:",
        stepExtra: `      - uses: actions/checkout@${SHA} # v1.2.3
        with:
          ref: \${{ github.head_ref }}
`,
      }),
      rule: "pull-request-target-checkout",
      detail: "github.head_ref",
    },
    {
      name: "pull_request_target checking out refs/pull/*/merge",
      text: goodWorkflow({
        trigger: "pull_request_target:",
        stepExtra: `      - uses: actions/checkout@${SHA} # v1.2.3
        with:
          ref: refs/pull/\${{ github.event.number }}/merge
`,
      }),
      rule: "pull-request-target-checkout",
      detail: "refs/pull/",
    },
  ];

  for (const { name, text, rule, detail } of cases) {
    it(`${name} -> ${rule}`, () => {
      const violations = checkWorkflow("fixture.yml", text);
      const hit = violations.find((violation) => violation.rule === rule);
      assert.ok(hit, `expected ${rule}, got ${JSON.stringify(violations)}`);
      assert.ok(hit.message.includes(detail), `message "${hit.message}" must name "${detail}"`);
      assert.equal(hit.file, "fixture.yml");
    });
  }

  const allowed = [
    {
      name: "a local composite action (no SHA possible)",
      text: goodWorkflow().replace(`actions/checkout@${SHA} # v1.2.3`, "./actions/local"),
    },
    {
      name: "a docker image pinned by digest",
      text: goodWorkflow().replace(
        `actions/checkout@${SHA} # v1.2.3`,
        `docker://alpine@sha256:${"a".repeat(64)}`,
      ),
    },
    {
      name: "github.event passed through env (the safe pattern)",
      text: goodWorkflow({
        stepExtra: `      - name: safe
        shell: bash
        env:
          PR_TITLE: \${{ github.event.pull_request.title }}
        run: echo "$PR_TITLE"
`,
      }),
    },
    {
      name: "github.event.number in a concurrency group",
      text: goodWorkflow().replace("jobs:", "concurrency:\n  group: g-${{ github.event.pull_request.number }}\njobs:"),
    },
    {
      name: "pull_request_target that checks out the base (no ref)",
      text: goodWorkflow({ trigger: "pull_request_target:" }),
    },
    {
      name: "top-level permissions with read scopes only",
      text: goodWorkflow({ topPermissions: "permissions:\n  contents: read" }).replace(
        "    permissions:\n      contents: read\n",
        "",
      ),
    },
    {
      name: "per-job permissions with no top-level block",
      text: goodWorkflow({ topPermissions: "" }),
    },
  ];

  for (const { name, text } of allowed) {
    it(`allows ${name}`, () => {
      assert.deepEqual(checkWorkflow("fixture.yml", text), []);
    });
  }

  it("reports a reusable-workflow job `uses:` that is not SHA-pinned", () => {
    const text = goodWorkflow({
      jobs: `  call:
    permissions:
      contents: read
    uses: owner/repo/.github/workflows/x.yml@main
`,
    });
    assert.deepEqual(rulesOf(text), ["unpinned-action"]);
  });

  it("fails loudly on workflow text that is not valid YAML", () => {
    assert.throws(() => checkWorkflow("broken.yml", "jobs: [unclosed"), /broken\.yml/);
  });

  it("fails loudly on a workflow with no jobs mapping", () => {
    assert.throws(() => checkWorkflow("empty.yml", "name: nothing\n"), /empty\.yml.*jobs/);
  });
});

describe("negative: actionlint.yml must always report", () => {
  const actionlintCases = [
    {
      name: "paths under pull_request",
      text: goodWorkflow({ trigger: "pull_request:\n    paths:\n      - '.github/workflows/**'" }),
    },
    {
      name: "paths-ignore under pull_request",
      text: goodWorkflow({ trigger: "pull_request:\n    paths-ignore:\n      - 'docs/**'" }),
    },
    {
      name: "paths under push",
      text: goodWorkflow({ trigger: "push:\n    branches: [main]\n    paths:\n      - '.github/**'" }),
    },
  ];

  for (const { name, text } of actionlintCases) {
    it(`actionlint.yml with ${name} -> actionlint-paths-filter`, () => {
      assert.deepEqual(rulesOf(text, "actionlint.yml"), ["actionlint-paths-filter"]);
    });

    it(`the same trigger in ci.yml is not an actionlint violation (${name})`, () => {
      assert.deepEqual(rulesOf(text, "ci.yml"), []);
    });
  }

  it("actionlint.yml with no filters is clean", () => {
    assert.deepEqual(rulesOf(goodWorkflow({ trigger: "pull_request:\n  push:\n    branches: [main]" }), "actionlint.yml"), []);
  });
});

describe("negative: dependabot and CODEOWNERS checks", () => {
  const dependabot = (ecosystems) =>
    `version: 2\nupdates:\n${ecosystems.map((e) => `  - package-ecosystem: "${e}"\n    directory: "/"\n    schedule:\n      interval: weekly\n`).join("")}`;

  it("accepts github-actions + npm", () => {
    assert.deepEqual(checkDependabot(dependabot(["github-actions", "npm"])), []);
  });

  for (const missing of ["github-actions", "npm"]) {
    it(`reports ${missing} missing`, () => {
      const present = ["github-actions", "npm"].filter((e) => e !== missing);
      const violations = checkDependabot(dependabot(present));
      assert.deepEqual(
        violations.map((v) => v.rule),
        ["dependabot-ecosystem"],
      );
      assert.ok(violations[0].message.includes(missing));
    });
  }

  it("reports an ecosystem declared for a directory other than /", () => {
    const text = dependabot(["github-actions", "npm"]).replace(/directory: "\/"/, 'directory: "/sub"');
    assert.deepEqual(
      checkDependabot(text).map((v) => v.rule),
      ["dependabot-ecosystem"],
    );
  });

  const owners = (lines) => lines.join("\n") + "\n";

  it("accepts a CODEOWNERS that covers * and the critical paths", () => {
    assert.deepEqual(
      checkCodeowners(owners(["* @a", "/.github/ @a", "/infra/ @a", "/actions/ @a"])),
      [],
    );
  });

  it("accepts glob forms of the critical paths", () => {
    assert.deepEqual(
      checkCodeowners(owners(["* @a", ".github/** @a", "infra/** @a", "actions/** @a"])),
      [],
    );
  });

  it("reports a CODEOWNERS without a * rule", () => {
    const rules = checkCodeowners(owners([".github/** @a", "infra/** @a", "actions/** @a"])).map((v) => v.rule);
    assert.deepEqual(rules, ["codeowners-default"]);
  });

  it("reports a * rule with no owner", () => {
    const rules = checkCodeowners(owners(["*", ".github/** @a", "infra/** @a", "actions/** @a"])).map((v) => v.rule);
    assert.deepEqual(rules, ["codeowners-default"]);
  });

  for (const missing of [".github", "infra", "actions"]) {
    it(`reports a missing explicit ${missing} line`, () => {
      const lines = ["* @a", ".github/** @a", "infra/** @a", "actions/** @a"].filter((l) => !l.startsWith(missing));
      const violations = checkCodeowners(owners(lines));
      assert.deepEqual(
        violations.map((v) => v.rule),
        ["codeowners-critical-path"],
      );
      assert.ok(violations[0].message.includes(missing));
    });
  }

  it("ignores commented-out ownership lines", () => {
    const rules = checkCodeowners(owners(["# * @a", ".github/** @a", "infra/** @a", "actions/** @a"])).map((v) => v.rule);
    assert.deepEqual(rules, ["codeowners-default"]);
  });
});

describe("negative: checkRepository on a mutated copy of the repository", () => {
  // The files checkRepository reads: copy exactly those into a scratch tree.
  function scratchRepo() {
    const dir = mkdtempSync(path.join(tmpdir(), "workflow-policy-"));
    created.push(dir);
    mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
    for (const file of readdirSync(path.join(repoRoot, ".github", "workflows"))) {
      cpSync(path.join(repoRoot, ".github", "workflows", file), path.join(dir, ".github", "workflows", file));
    }
    for (const file of [...GOVERNANCE_FILES, ".github/dependabot.yml", ".github/CODEOWNERS"]) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      cpSync(path.join(repoRoot, file), path.join(dir, file));
    }
    return dir;
  }

  it("the unmutated scratch copy is clean (guards the harness)", () => {
    assert.deepEqual(checkRepository(scratchRepo()), []);
  });

  for (const required of REQUIRED_WORKFLOWS) {
    it(`reports the missing required workflow ${required}`, () => {
      const dir = scratchRepo();
      rmSync(path.join(dir, ".github", "workflows", required));
      const violations = checkRepository(dir);
      assert.ok(
        violations.some((v) => v.rule === "required-workflow" && v.message.includes(required)),
        JSON.stringify(violations),
      );
    });
  }

  for (const file of GOVERNANCE_FILES) {
    it(`reports the missing governance file ${file}`, () => {
      const dir = scratchRepo();
      rmSync(path.join(dir, file));
      const violations = checkRepository(dir);
      assert.ok(
        violations.some((v) => v.rule === "governance-file" && v.message.includes(file)),
        JSON.stringify(violations),
      );
    });

    it(`reports the empty governance file ${file}`, () => {
      const dir = scratchRepo();
      writeFileSync(path.join(dir, file), "  \n");
      const violations = checkRepository(dir);
      assert.ok(
        violations.some((v) => v.rule === "governance-file" && v.message.includes(file)),
        JSON.stringify(violations),
      );
    });
  }

  it("reports an actionlint.yml that gained a paths filter", () => {
    const dir = scratchRepo();
    const file = path.join(dir, ".github", "workflows", "actionlint.yml");
    writeFileSync(file, readFileSync(file, "utf8").replace("pull_request:", "pull_request:\n    paths:\n      - 'x/**'"));
    const violations = checkRepository(dir);
    assert.ok(violations.some((v) => v.rule === "actionlint-paths-filter"), JSON.stringify(violations));
  });

  it("reports a violation in a newly added workflow file (the file list is discovered)", () => {
    const dir = scratchRepo();
    writeFileSync(path.join(dir, ".github", "workflows", "extra.yml"), goodWorkflow().replace(SHA, "main"));
    const violations = checkRepository(dir);
    assert.ok(
      violations.some((v) => v.rule === "unpinned-action" && v.file === "extra.yml"),
      JSON.stringify(violations),
    );
  });
});
