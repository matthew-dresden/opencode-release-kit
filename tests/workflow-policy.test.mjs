// Workflow rules of scripts/workflow-policy.mjs.
//
// Positive: every real workflow file (discovered, so a new workflow is covered
// automatically) satisfies every rule. Negative: deliberately bad fixtures are
// fed to the same checker and must produce the specific violation, so each
// rule is proven able to fail. Allowed variants pin what must NOT be flagged.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import { PRIVILEGED_TRIGGERS, PRIVILEGED_TRIGGER_ALLOWLIST, checkAction, checkWorkflow, listWorkflowFiles } from "../scripts/workflow-policy.mjs";
import {
  EXPECTED_PRIVILEGED_TRIGGERS,
  EXPECTED_PRIVILEGED_TRIGGER_ALLOWLIST,
  REPO_ROOT,
  SHA,
  cleanupScratch,
  compositeAction,
  joinSteps,
  runScript,
  withScript,
  workflow,
} from "./helpers/fixtures.mjs";

after(cleanupScratch);

const rulesOf = (text, file = "fixture.yml") => checkWorkflow(file, text).map((v) => v.rule);

// The owner-approved allowlist a fixture named fixture.yml would need for the privileged triggers.
const APPROVED = { privilegedAllowlist: ["fixture.yml"] };
const checkApproved = (text) => checkWorkflow("fixture.yml", text, APPROVED);
const approvedRulesOf = (text) => checkApproved(text).map((v) => v.rule);

// A local `uses:` as a step of a known-good workflow, and as a whole job.
const asStep = (uses) => workflow({ checkoutUses: JSON.stringify(uses), checkoutWith: "" });
const asJob = (uses) => workflow().replace("jobs:", `jobs:\n  call:\n    permissions:\n      contents: read\n    uses: ${JSON.stringify(uses)}`);

function assertViolation(violations, rule, detail) {
  const hit = violations.find((v) => v.rule === rule);
  assert.ok(hit, `expected ${rule}, got ${JSON.stringify(violations)}`);
  if (detail !== undefined) assert.ok(hit.message.includes(detail), `message "${hit.message}" must include "${detail}"`);
  return hit;
}

describe("positive: the real workflows satisfy every rule", () => {
  const files = listWorkflowFiles(REPO_ROOT);

  it("discovers the workflow files", () => {
    assert.deepEqual(files, ["actionlint.yml", "ci.yml", "codeql.yml", "mutation-report.yml", "release.yml", "secret-probe.yml", "security.yml", "verdict-gate-demo.yml"]);
  });

  for (const file of files) {
    it(`${file} has no violations`, () => {
      const text = readFileSync(path.join(REPO_ROOT, ".github", "workflows", file), "utf8");
      assert.deepEqual(checkWorkflow(file, text), []);
    });
  }
});

describe("the known-good fixture", () => {
  it("has no violations (guards the fixtures themselves)", () => {
    assert.deepEqual(checkWorkflow("fixture.yml", workflow()), []);
  });

  it("violations carry the file name they were found in", () => {
    const [violation] = checkWorkflow("some.yml", workflow({ checkoutUses: "actions/checkout@v7" }));
    assert.equal(violation.file, "some.yml");
  });
});

describe("unpinned-action", () => {
  const bad = [
    ["tag", "actions/checkout@v7"],
    ["branch", "actions/checkout@main"],
    ["no ref", "actions/checkout"],
    ["short 39-hex", SHA.slice(1)],
    ["41-hex", `${SHA}a`],
    ["uppercase hex", SHA.toUpperCase()],
    ["a non-hex character", `${SHA.slice(0, -1)}g`],
    ["sha256: prefix with 63 hex", `sha256:${"a".repeat(63)}`],
  ];
  for (const [name, ref] of bad) {
    const value = ref.includes("/") || ref === "actions/checkout" ? ref : `actions/checkout@${ref}`;
    it(`rejects ${name} (${value})`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ checkoutUses: `"${value}"` }));
      assert.deepEqual(violations.map((v) => v.rule), ["unpinned-action"]);
      assertViolation(violations, "unpinned-action", value);
    });
  }

  const malformed = [
    ["no owner", `@${SHA}`],
    ["empty owner", `/repo@${SHA}`],
    ["empty repo", `owner/@${SHA}`],
    ["no slash", `owner@${SHA}`],
    ["two ats", `a/b@c@${SHA}`],
    ["whitespace in the name", `a b/c@${SHA}`],
  ];
  for (const [name, value] of malformed) {
    it(`rejects a ${name} pin (${value})`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ checkoutUses: `"${value}"`, checkoutWith: "" }));
      assert.ok(violations.some((v) => v.rule === "unpinned-action"), JSON.stringify(violations));
    });
  }

  const docker = [
    ["a tag", "docker://alpine:3.20"],
    ["a 63-hex digest", `docker://alpine@sha256:${"a".repeat(63)}`],
    ["a 65-hex digest", `docker://alpine@sha256:${"a".repeat(65)}`],
    ["an uppercase digest", `docker://alpine@sha256:${"A".repeat(64)}`],
    ["a sha1 digest", `docker://alpine@sha1:${"a".repeat(40)}`],
  ];
  for (const [name, value] of docker) {
    it(`rejects docker image by ${name}`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ checkoutUses: `"${value}"`, checkoutWith: "" }));
      assert.deepEqual(violations.map((v) => v.rule), ["unpinned-action"]);
    });
  }

  const acceptedNames = ["9owner/repo9", "own_er/re_po", "own.er/re.po", "own-er/re-po", "Owner/Repo", "a/b/c/d"];
  for (const name of acceptedNames) {
    it(`accepts the pinned reference ${name}@sha with every allowed name character`, () => {
      assert.deepEqual(rulesOf(workflow({ checkoutUses: `"${name}@${SHA}" # v1`, checkoutWith: "" })), []);
    });
  }

  const stillUnpinned = [
    ["a second @ inside the path", `a/b/c@d@${SHA}`],
    ["an empty path after the slash", `a/b/@${SHA}`],
    ["docker with an empty image name", `docker://@sha256:${"a".repeat(64)}`],
    ["a space in the path", `a/b/c d@${SHA}`],
    ["a path starting with a dot", `.evil/repo@main`],
    ["a parent-relative path", `../x`],
    ["a dot-slash prefix without the slash", `.x`],
    ["docker with a second reference mid-string", `docker://alpine:3 docker://x@sha256:${"a".repeat(64)}`],
    ["docker with a space in the image name", `docker://alp ine@sha256:${"a".repeat(64)}`],
    ["a colon in the owner", `own:er/repo@${SHA}`],
    ["a question mark in the owner", `own?er/repo@${SHA}`],
    ["an equals sign in the owner", `own=er/repo@${SHA}`],
  ];
  for (const [name, value] of stillUnpinned) {
    it(`rejects ${name}`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ checkoutUses: `"${value}"`, checkoutWith: "" }));
      assert.deepEqual(violations.map((v) => v.rule), ["unpinned-action"]);
    });
  }

  it("accepts a docker digest using every hex character", () => {
    const value = `docker://alpine@sha256:${"0123456789abcdef".repeat(4)}`;
    assert.deepEqual(rulesOf(workflow({ checkoutUses: `"${value}"`, checkoutWith: "" })), []);
  });

  it("accepts a docker image pinned by a 64-hex digest without a version comment", () => {
    const value = `docker://alpine@sha256:${"a".repeat(64)}`;
    assert.deepEqual(rulesOf(workflow({ checkoutUses: `"${value}"`, checkoutWith: "" })), []);
  });

  it("accepts a local action without a SHA or a comment", () => {
    assert.deepEqual(rulesOf(workflow({ checkoutUses: "./actions/local", checkoutWith: "" })), []);
  });

  it("accepts an action path below the repo (owner/repo/path@sha)", () => {
    assert.deepEqual(rulesOf(workflow({ checkoutUses: `github/codeql-action/init@${SHA} # v4.1.0`, checkoutWith: "" })), []);
  });

  it("checks a reusable-workflow job `uses:`", () => {
    const text = workflow({ steps: "" }).replace(
      "jobs:",
      "jobs:\n  call:\n    permissions:\n      contents: read\n    uses: owner/repo/.github/workflows/x.yml@main",
    );
    assertViolation(checkWorkflow("fixture.yml", text), "unpinned-action", "owner/repo/.github/workflows/x.yml@main");
  });

  const reusable = (comment, extra = "") =>
    workflow().replace(
      "jobs:",
      `jobs:\n  call:\n    permissions:\n      contents: read\n    uses: owner/repo/.github/workflows/x.yml@${SHA}${comment}${extra}`,
    );

  it("accepts a SHA-pinned reusable-workflow job that carries its version comment", () => {
    assert.deepEqual(rulesOf(reusable(" # v1.2.3")), []);
  });

  it("labels a reusable-workflow job finding with the job", () => {
    const violations = checkWorkflow("fixture.yml", reusable(""));
    assertViolation(violations, "missing-version-comment", 'job "call"');
  });

  it("does not treat a reusable job's with.script as a script of this workflow", () => {
    const text = reusable(" # v1.2.3", "\n    with:\n      script: ${{ github.event.issue.title }}");
    assert.deepEqual(rulesOf(text), []);
  });

  it("checks every step of every job", () => {
    const second = `  second:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: "actions/checkout@v9"
        with:
          persist-credentials: false
`;
    const violations = checkWorkflow("fixture.yml", `${workflow()}${second}`);
    assert.deepEqual(violations.map((v) => v.rule), ["unpinned-action"]);
    assert.ok(violations[0].message.includes('"second"'), violations[0].message);
  });
});

describe("missing-version-comment", () => {
  const bad = [
    ["no comment", ""],
    ["# pinned", " # pinned"],
    ["# fixes #123", " # fixes #123"],
    ["# v with no digits", " # v"],
    ["a version without the v", " # 1.2.3"],
    ["# v1.x", " # v1.x"],
    ["# version 1", " # version 1"],
    ["a version that is not at the start", " # see v1.2.3"],
    ["a dangling dot", " # v1."],
    ["a dangling pre-release dash", " # v1.2.3-"],
  ];
  for (const [name, comment] of bad) {
    it(`flags a SHA pin with ${name}`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ checkoutUses: `actions/checkout@${SHA}${comment}` }));
      assert.deepEqual(violations.map((v) => v.rule), ["missing-version-comment"]);
      assertViolation(violations, "missing-version-comment", `actions/checkout@${SHA}`);
    });
  }

  const good = ["# v1", "# v1.2", "# v1.2.3", "# v4.39.5 (security fix)", "# v1.2.3-rc.1", "#v2.0.0", "# v10", "# v1.22.333", "# v1.2.3+build5"];
  for (const comment of good) {
    it(`accepts ${comment}`, () => {
      assert.deepEqual(rulesOf(workflow({ checkoutUses: `actions/checkout@${SHA} ${comment}` })), []);
    });
  }

  it("says the comment must be on the same line as uses:", () => {
    const violations = checkWorkflow("fixture.yml", workflow({ checkoutUses: `actions/checkout@${SHA}` }));
    assertViolation(violations, "missing-version-comment", "on the same line as uses:");
  });

  it("flags a quoted uses value without a comment", () => {
    const text = workflow({ checkoutUses: `"actions/checkout@${SHA}"` });
    assert.deepEqual(rulesOf(text), ["missing-version-comment"]);
  });

  it("flags a single-quoted uses value without a comment", () => {
    const text = workflow({ checkoutUses: `'actions/checkout@${SHA}'` });
    assert.deepEqual(rulesOf(text), ["missing-version-comment"]);
  });

  it("accepts a quoted uses value with a comment", () => {
    const text = workflow({ checkoutUses: `"actions/checkout@${SHA}" # v1.2.3` });
    assert.deepEqual(rulesOf(text), []);
  });

  it("flags a name-then-uses step (no dash before uses) without a comment", () => {
    const text = workflow({
      checkout: `- name: Checkout\n        uses: actions/checkout@${SHA}\n        with:\n          persist-credentials: false`,
    });
    assert.deepEqual(rulesOf(text), ["missing-version-comment"]);
  });

  it("accepts a name-then-uses step with a comment", () => {
    const text = workflow({
      checkout: `- name: Checkout\n        uses: actions/checkout@${SHA} # v1.2.3\n        with:\n          persist-credentials: false`,
    });
    assert.deepEqual(rulesOf(text), []);
  });

  it("flags a flow-style step without a comment on the value", () => {
    const text = workflow({ checkout: `- {uses: "actions/checkout@${SHA}", with: {persist-credentials: false}}` });
    assert.deepEqual(rulesOf(text), ["missing-version-comment"]);
  });

  it("flags a SHA-pinned reusable-workflow job without a comment", () => {
    const text = workflow().replace(
      "jobs:",
      `jobs:\n  call:\n    permissions:\n      contents: read\n    uses: owner/repo/.github/workflows/x.yml@${SHA}`,
    );
    assertViolation(checkWorkflow("fixture.yml", text), "missing-version-comment", "x.yml");
  });

  it("does not demand a comment on a local action", () => {
    assert.deepEqual(rulesOf(workflow({ checkoutUses: "./actions/local", checkoutWith: "" })), []);
  });
});

describe("local-action-outside-scan", () => {
  const OUTSIDE = ["./", "./.", "./tools/x", "./ci/foo", "./actions/../tools/x", "./.github/../tools/x", "./../x", "./actionsx/y", "./.github-extra/x", "./Actions/x"];
  const INSIDE = ["./actions", "./actions/x", "./actions/a/../b", "./actions//x", "./.github/actions/x", "./.github/workflows/x.yml", "./.github"];

  for (const uses of OUTSIDE) {
    it(`flags the local reference ${JSON.stringify(uses)} (a step, a job and a composite action step)`, () => {
      for (const text of [asStep(uses), asJob(uses)]) {
        const violations = checkWorkflow("fixture.yml", text);
        assert.deepEqual(violations.map((v) => v.rule), ["local-action-outside-scan"], text);
        assertViolation(violations, "local-action-outside-scan", `"${uses}"`);
        assertViolation(violations, "local-action-outside-scan", "only actions/ and .github/ are scanned");
      }
      const action = checkAction("actions/x/action.yml", compositeAction(`- uses: ${JSON.stringify(uses)}`));
      assert.deepEqual(action.map((v) => v.rule), ["local-action-outside-scan"]);
      assert.equal(action[0].file, "actions/x/action.yml");
    });
  }

  const BACKSLASHED = ["./actions/..\\x", "./actions/x/..\\..\\y", "./actions\\x", "./.github\\actions\\x"];
  for (const uses of BACKSLASHED) {
    it(`flags the backslash local reference ${JSON.stringify(uses)} (a step, a job and a composite action step)`, () => {
      assert.ok(uses.includes("\\"));
      for (const text of [asStep(uses), asJob(uses)]) {
        const violations = checkWorkflow("fixture.yml", text);
        assert.deepEqual(violations.map((v) => v.rule), ["local-action-outside-scan"], text);
        assertViolation(violations, "local-action-outside-scan", `"${uses}"`);
        assertViolation(violations, "local-action-outside-scan", "backslash");
        assertViolation(violations, "local-action-outside-scan", "Windows path separator");
      }
      const action = checkAction("actions/x/action.yml", compositeAction(`- uses: ${JSON.stringify(uses)}`));
      assert.deepEqual(action.map((v) => v.rule), ["local-action-outside-scan"]);
      assertViolation(action, "local-action-outside-scan", "backslash");
      assert.equal(action[0].file, "actions/x/action.yml");
    });
  }

  for (const uses of INSIDE) {
    it(`accepts the local reference ${JSON.stringify(uses)} (a step, a job and a composite action step)`, () => {
      assert.deepEqual(rulesOf(asStep(uses)), []);
      assert.deepEqual(rulesOf(asJob(uses)), []);
      assert.deepEqual(checkAction("actions/x/action.yml", compositeAction(`- uses: ${JSON.stringify(uses)}`)), []);
    });
  }
});

describe("local-action-in-workflows: a local reference that resolves to the workflows directory", () => {
  const IN_WORKFLOWS = ["./.github/workflows", "./.github/workflows/", "./.github/workflows/.", "./.github/workflows//", "./.github/workflows/sub/..", "./actions/../.github/workflows", "./.github/workflows/./"];
  const REUSABLE_WORKFLOWS = ["./.github/workflows/x.yml", "./.github/workflows/sub/x.yml", "./.github/workflows/ci.yml", "./.github/workflows/action.yml"];

  for (const uses of IN_WORKFLOWS) {
    it(`flags ${JSON.stringify(uses)} (a step, a job and a composite action step), saying it runs .github/workflows/action.yml and is not allowed`, () => {
      for (const text of [asStep(uses), asJob(uses)]) {
        const violations = checkWorkflow("fixture.yml", text);
        assert.deepEqual(violations.map((v) => v.rule), ["local-action-in-workflows"], text);
        assertViolation(violations, "local-action-in-workflows", `"${uses}"`);
        assertViolation(violations, "local-action-in-workflows", "resolves to the workflows directory");
        assertViolation(violations, "local-action-in-workflows", "runs .github/workflows/action.yml");
        assertViolation(violations, "local-action-in-workflows", "not allowed");
      }
      const action = checkAction("actions/x/action.yml", compositeAction(`- uses: ${JSON.stringify(uses)}`));
      assert.deepEqual(action.map((v) => v.rule), ["local-action-in-workflows"]);
      assert.equal(action[0].file, "actions/x/action.yml");
    });
  }

  for (const uses of REUSABLE_WORKFLOWS) {
    it(`still accepts the reusable-workflow reference ${JSON.stringify(uses)}`, () => {
      assert.deepEqual(rulesOf(asStep(uses)), []);
      assert.deepEqual(rulesOf(asJob(uses)), []);
    });
  }
});

describe("runs-in-workflow: a workflow is not an action", () => {
  const withRuns = (runs) => `${workflow()}${runs}`;

  for (const [name, runs] of [
    ["a composite runs block", "runs:\n  using: composite\n  steps: []\n"],
    ["a node runs block", "runs:\n  using: node20\n  main: index.js\n"],
    ["a null runs key", "runs:\n"],
    ["a scalar runs key", "runs: 5\n"],
  ]) {
    it(`reports ${name} at the top level of a workflow, saying a workflow is not an action`, () => {
      const violations = checkWorkflow("fixture.yml", withRuns(runs));
      assert.deepEqual(violations.map((v) => v.rule), ["runs-in-workflow"]);
      assertViolation(violations, "runs-in-workflow", '"runs"');
      assertViolation(violations, "runs-in-workflow", "a workflow is not an action");
      assert.equal(violations[0].file, "fixture.yml");
    });
  }

  it("does not report a runs key that is not at the top level (a job or step field named runs)", () => {
    assert.deepEqual(rulesOf(workflow({ jobExtra: "env:\n      runs: x" })), []);
    assert.deepEqual(rulesOf(workflow({ steps: "- name: runs\n        shell: bash\n        run: echo runs" })), []);
  });

  it("does not report a workflow without a runs key", () => {
    assert.deepEqual(rulesOf(workflow()), []);
  });
});

describe("missing-shell", () => {
  const bad = [
    ["no shell", null],
    ["sh", "sh"],
    ["pwsh", "pwsh"],
    ["bash -e {0} (drops pipefail)", "bash -e {0}"],
    ["python", "python"],
  ];
  for (const [name, shell] of bad) {
    it(`flags a run step with ${name}`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ runStep: runScript("echo hi", { name: "say", shell }) }));
      assert.deepEqual(violations.map((v) => v.rule), ["missing-shell"]);
      assertViolation(violations, "missing-shell", '"say"');
    });
  }

  it("flags a run step with a defaults.run.shell only (explicit per-step shell is required)", () => {
    const text = workflow({ jobExtra: "defaults:\n      run:\n        shell: bash", runStep: runScript("echo hi", { shell: null }) });
    assert.deepEqual(rulesOf(text), ["missing-shell"]);
  });

  it("labels an unnamed step by its position", () => {
    const text = workflow({ runStep: "- run: echo hi" });
    assertViolation(checkWorkflow("fixture.yml", text), "missing-shell", "#2");
  });

  it("does not flag steps without a run script", () => {
    assert.deepEqual(rulesOf(workflow({ steps: `- uses: ./actions/local\n        name: x` })), []);
  });
});

describe("permissions", () => {
  it("flags a job with no permissions when the workflow declares none", () => {
    const violations = checkWorkflow("fixture.yml", workflow({ top: "", jobPermissions: "" }));
    assert.deepEqual(violations.map((v) => v.rule), ["missing-permissions"]);
    assertViolation(violations, "missing-permissions", '"build"');
  });

  it("names only the job that lacks permissions", () => {
    const second = `  other:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
        shell: bash
`;
    const violations = checkWorkflow("fixture.yml", `${workflow({ top: "" })}${second}`);
    assert.deepEqual(violations.map((v) => v.rule), ["missing-permissions"]);
    assert.ok(violations[0].message.includes('"other"') && !violations[0].message.includes('"build"'), violations[0].message);
  });

  it("flags a write scope at the workflow top level, naming the scope", () => {
    const violations = checkWorkflow("fixture.yml", workflow({ top: "permissions:\n  contents: write" }));
    assert.deepEqual(violations.map((v) => v.rule), ["top-level-write-permission"]);
    assertViolation(violations, "top-level-write-permission", "contents");
  });

  it("reports exactly the write scopes at the top level", () => {
    const violations = checkWorkflow("fixture.yml", workflow({ top: "permissions:\n  contents: read\n  issues: write\n  checks: write" }));
    assert.deepEqual(violations.map((v) => v.rule), ["top-level-write-permission", "top-level-write-permission"]);
    assert.ok(violations[0].message.includes("issues") && violations[1].message.includes("checks"));
  });

  it("flags write-all at the workflow top level", () => {
    const violations = checkWorkflow("fixture.yml", workflow({ top: "permissions: write-all" }));
    assert.deepEqual(violations.map((v) => v.rule), ["top-level-write-permission"]);
    assertViolation(violations, "top-level-write-permission", "write-all");
  });

  it("flags write-all at job level with the write-all-permission rule", () => {
    const violations = checkWorkflow("fixture.yml", workflow({ jobPermissions: "permissions: write-all" }));
    assert.deepEqual(violations.map((v) => v.rule), ["write-all-permission"]);
    assertViolation(violations, "write-all-permission", '"build"');
  });

  it("allows write scopes at job level", () => {
    assert.deepEqual(rulesOf(workflow({ jobPermissions: "permissions:\n      contents: write\n      security-events: write" })), []);
  });

  const allowed = [
    ["contents: none", { jobPermissions: "permissions:\n      contents: none" }],
    ["empty job permissions", { jobPermissions: "permissions: {}" }],
    ["top-level read-all and no job block", { top: "permissions: read-all", jobPermissions: "" }],
    ["top-level read scopes and no job block", { top: "permissions:\n  contents: read", jobPermissions: "" }],
    ["top-level empty block and no job block", { top: "permissions: {}", jobPermissions: "" }],
    ["top-level contents: none and no job block", { top: "permissions:\n  contents: none", jobPermissions: "" }],
    ["top-level read and none scopes together", { top: "permissions:\n  contents: read\n  issues: none", jobPermissions: "" }],
    ["per-job permissions and no top-level block", { top: "" }],
  ];
  for (const [name, options] of allowed) {
    it(`allows ${name}`, () => {
      assert.deepEqual(rulesOf(workflow(options)), []);
    });
  }
});

describe("event-interpolation-in-run", () => {
  const flagged = [
    ["github.event field", "github.event.pull_request.title"],
    ["mixed-case github.event", "GitHub.Event.Pull_Request.Title"],
    ["bracket event", "github['event']['pull_request']['title']"],
    ["double-quoted bracket event", 'github["event"].issue.title'],
    ["spaced bracket event", "github[ 'event' ].issue.title"],
    ["bracket head_ref", "github['head_ref']"],
    ["dynamic bracket index", "github[format('{0}', 'event')].issue.title"],
    ["toJSON(github.event)", "toJSON(github.event)"],
    ["toJSON(github)", "toJSON(github)"],
    ["bare github object", "github"],
    ["bare github.event object", "github.event"],
    ["github.head_ref", "github.head_ref"],
    ["github.ref_name", "github.ref_name"],
    ["github.ref", "github.ref"],
    ["github.actor", "github.actor"],
    ["github.triggering_actor", "github.triggering_actor"],
    ["inputs field", "inputs.name"],
    ["bracket inputs", "inputs['name']"],
    ["bare inputs object", "inputs"],
    ["toJSON(inputs)", "toJSON(inputs)"],
    ["github.event.inputs", "github.event.inputs.name"],
    ["a function wrapping an event field", "format('{0}', github.event.issue.title)"],
    ["an unsafe field next to a safe one", "github.event_name == 'push' && github.ref_name"],
    // env.*, steps.*.outputs.* and needs.*.outputs.* are expanded into the
    // script text exactly like github.event.*: a value copied through them
    // is the same injection.
    ["env field", "env.FOO"],
    ["upper-case env field", "ENV.FOO"],
    ["bracket env", "env['FOO']"],
    ["bare env object", "env"],
    ["toJSON(env)", "toJSON(env)"],
    ["a function wrapping an env field", "format('{0}', env.T)"],
    ["step output", "steps.build.outputs.value"],
    ["step output with a hyphenated id", "steps.my-id.outputs.v"],
    ["bracket step output", "steps['build'].outputs.value"],
    ["bracket outputs key", "steps.build['outputs'].value"],
    ["the whole outputs map", "steps.build.outputs"],
    ["a bare step reference", "steps.build"],
    ["toJSON(steps)", "toJSON(steps)"],
    ["needs output", "needs.build.outputs.value"],
    ["bracket needs output", "needs['build'].outputs.value"],
    ["a bare needs reference", "needs.build"],
    ["toJSON(needs)", "toJSON(needs)"],
    ["an empty step id before outcome", "steps..outcome"],
    ["a longer word than outcome", "steps.x.outcomes"],
    ["a longer word than result", "needs.a.resultant"],
  ];
  for (const [name, expression] of flagged) {
    it(`flags ${name}: \${{ ${expression} }}`, () => {
      const text = workflow({ steps: runScript(`echo "\${{ ${expression} }}"`, { name: "unsafe" }) });
      const violations = checkWorkflow("fixture.yml", text);
      assert.deepEqual(violations.map((v) => v.rule), ["event-interpolation-in-run"]);
      assertViolation(violations, "event-interpolation-in-run", expression);
    });
  }

  it("flags a multi-line expression and shows it on one line", () => {
    const text = workflow({ steps: runScript("echo \"${{\n  github.event.issue.title\n}}\"", { name: "unsafe" }) });
    const violations = checkWorkflow("fixture.yml", text);
    assert.deepEqual(violations.map((v) => v.rule), ["event-interpolation-in-run"]);
    assertViolation(violations, "event-interpolation-in-run", "${{ github.event.issue.title }}");
  });

  it("shows a multi-line expression with its inner whitespace collapsed to single spaces", () => {
    const text = workflow({ steps: runScript("echo \"${{ github.event.issue.title ||\n      'x'   }}\"", { name: "unsafe" }) });
    assertViolation(checkWorkflow("fixture.yml", text), "event-interpolation-in-run", "${{ github.event.issue.title || 'x' }}");
  });

  it("says which kind of script carried the expression", () => {
    const run = checkWorkflow("fixture.yml", workflow({ steps: runScript('echo "${{ github.head_ref }}"') }));
    assertViolation(run, "event-interpolation-in-run", "into a run script");
    const script = checkWorkflow("fixture.yml", workflow({ steps: withScript(`owner/some-action@${SHA}`, "x(${{ github.head_ref }})") }));
    assertViolation(script, "event-interpolation-in-run", "into a script input");
  });

  it("flags an expression on a later line of a multi-line script", () => {
    const text = workflow({ steps: runScript("set -euo pipefail\necho start\necho \"${{ github.head_ref }}\"", { name: "unsafe" }) });
    assert.deepEqual(rulesOf(text), ["event-interpolation-in-run"]);
  });

  it("reports one violation per unsafe expression and ignores the safe ones", () => {
    const text = workflow({
      steps: runScript("echo ${{ github.sha }} ${{ github.event.issue.title }} ${{ github.ref_name }} ${{ matrix.os }}", { name: "unsafe" }),
    });
    const violations = checkWorkflow("fixture.yml", text);
    assert.deepEqual(violations.map((v) => v.rule), ["event-interpolation-in-run", "event-interpolation-in-run"]);
    assert.ok(violations[0].message.includes("github.event.issue.title"));
    assert.ok(violations[1].message.includes("github.ref_name"));
  });

  it("flags with.script of a github-script step", () => {
    const text = workflow({ steps: withScript(`actions/github-script@${SHA}`, 'console.log("${{ github.event.issue.title }}")') });
    assertViolation(checkWorkflow("fixture.yml", text), "event-interpolation-in-run", "github.event.issue.title");
  });

  it("flags with.script of a mixed-case github-script reference", () => {
    const text = workflow({ steps: withScript(`Actions/GitHub-Script@${SHA}`, 'console.log("${{ github.event.issue.title }}")') });
    assertViolation(checkWorkflow("fixture.yml", text), "event-interpolation-in-run", "github.event.issue.title");
  });

  it("flags with.script of any other action (the input is executed as code)", () => {
    const text = workflow({ steps: withScript(`owner/some-action@${SHA}`, 'run("${{ github.event.issue.title }}")') });
    assertViolation(checkWorkflow("fixture.yml", text), "event-interpolation-in-run", "github.event.issue.title");
  });

  const allowed = [
    "github.event_name",
    "github.sha",
    "github.repository",
    "github.run_id",
    "github.reference",
    "runner.temp",
    "matrix.os",
    // result/outcome/conclusion are fixed vocabularies, not free text
    "needs.build.result",
    "needs.build.result == 'success'",
    "steps.build.outcome",
    "steps.build.conclusion",
    // matrix values are literals from the workflow file itself
    "matrix.env",
    "matrix.env.x",
    "matrix.environment",
    // names that merely end with, or start with, a flagged word
    "matrix.mygithub",
    "matrix.pregithub.event",
    "matrix.pregithub.ref",
    "matrix.preinputs.x",
    "matrix.inputs_x",
    "matrix.myenv",
    "matrix.steps.outputs.x",
    "matrix.needs.outputs.x",
    "matrix.steps",
    "environment",
    "stepsfoo",
    "needsfoo",
    "matrix.mysteps.outputs.y",
    "matrix.myneeds.outputs.y",
    "format('{0}', matrix.githubfoo)",
    "github.ref_protected",
    "github.actor_id",
  ];
  for (const expression of allowed) {
    it(`allows \${{ ${expression} }} in a run script`, () => {
      assert.deepEqual(rulesOf(workflow({ steps: runScript(`echo "\${{ ${expression} }}"`) })), []);
    });
  }

  it("flags the probed bypass: an untrusted value copied through env: and read as env.* in run", () => {
    const step = `- name: copy\n        shell: bash\n        env:\n          T: \${{ github.event.pull_request.title }}\n        run: echo "\${{ env.T }}"`;
    const violations = checkWorkflow("fixture.yml", workflow({ steps: step }));
    assert.deepEqual(violations.map((v) => v.rule), ["event-interpolation-in-run"]);
    assertViolation(violations, "event-interpolation-in-run", "env.T");
    assertViolation(violations, "event-interpolation-in-run", 'read it as "$VAR"');
  });

  it("flags the probed bypass: an untrusted step output expanded in a later run", () => {
    const first = `- id: title\n        name: produce\n        shell: bash\n        env:\n          T: \${{ github.event.pull_request.title }}\n        run: echo "value=$T" >> "$GITHUB_OUTPUT"`;
    const second = runScript('echo "${{ steps.title.outputs.value }}"', { name: "consume" });
    const violations = checkWorkflow("fixture.yml", workflow({ steps: joinSteps(first, second) }));
    assert.deepEqual(violations.map((v) => v.rule), ["event-interpolation-in-run"]);
    assertViolation(violations, "event-interpolation-in-run", "steps.title.outputs.value");
  });

  it("flags env.* inside with.script", () => {
    const text = workflow({ steps: withScript(`owner/some-action@${SHA}`, "run('${{ env.T }}')") });
    assertViolation(checkWorkflow("fixture.yml", text), "event-interpolation-in-run", "env.T");
  });

  it("allows reading the same values as shell variables", () => {
    const step = `- name: ok\n        shell: bash\n        env:\n          T: \${{ github.event.pull_request.title }}\n          OUT: \${{ steps.title.outputs.value }}\n          RES: \${{ needs.build.result }}\n        run: echo "$T $OUT $RES"`;
    assert.deepEqual(rulesOf(workflow({ steps: step })), []);
  });

  it("allows an untrusted value passed through env: (the safe pattern)", () => {
    const step = `- name: safe\n        shell: bash\n        env:\n          PR_TITLE: \${{ github.event.pull_request.title }}\n          REF: \${{ github.head_ref }}\n          WHO: \${{ inputs.who }}\n        run: echo "$PR_TITLE $REF $WHO"`;
    assert.deepEqual(rulesOf(workflow({ steps: step })), []);
  });

  it("allows github.event in non-script fields (concurrency, if, with)", () => {
    const text = workflow({ jobExtra: "if: github.event.pull_request.user.login != 'x'" }).replace(
      "jobs:",
      "concurrency:\n  group: g-${{ github.event.pull_request.number }}\njobs:",
    );
    assert.deepEqual(rulesOf(text), []);
  });

  it("allows with.script content that has no untrusted expression", () => {
    const text = workflow({ steps: withScript(`actions/github-script@${SHA}`, "core.info('hello ${{ github.sha }}')") });
    assert.deepEqual(rulesOf(text), []);
  });
});

describe("privileged-trigger-checkout", () => {
  // This block tests the checkout rules alone, so the fixture is approved for the privileged trigger.
  const triggers = [
    ["pull_request_target (mapping)", "on:\n  pull_request_target:"],
    ["pull_request_target (string)", "on: pull_request_target"],
    ["pull_request_target (array)", "on: [push, pull_request_target]"],
    ["workflow_run (mapping)", "on:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]"],
    ["workflow_run (string)", "on: workflow_run"],
  ];
  const refs = [
    ["PR head sha", "${{ github.event.pull_request.head.sha }}"],
    ["PR head ref", "${{ github.event.pull_request.head.ref }}"],
    ["PR merge commit", "${{ github.event.pull_request.merge_commit_sha }}"],
    ["github.head_ref", "${{ github.head_ref }}"],
    ["a bracket-form head sha", "${{ github['event']['pull_request']['head']['sha'] }}"],
    ["a double-quoted bracket-form head sha", '${{ github["event"]["pull_request"]["head"]["sha"] }}'],
    ["a spaced bracket-form head sha", "${{ github[ 'event' ][ 'pull_request' ][ 'head' ][ 'sha' ] }}"],
    ["an upper-case head sha", "${{ GITHUB.EVENT.PULL_REQUEST.HEAD.SHA }}"],
    ["refs/pull merge ref", "refs/pull/${{ github.event.number }}/merge"],
    ["a literal refs/pull head ref", "refs/pull/123/head"],
    ["workflow_run head_sha", "${{ github.event.workflow_run.head_sha }}"],
    ["workflow_run head_branch", "${{ github.event.workflow_run.head_branch }}"],
  ];
  for (const [triggerName, on] of triggers) {
    for (const [refName, ref] of refs) {
      it(`flags ${triggerName} checking out ${refName}`, () => {
        const quoted = ref.includes('"') ? `'${ref}'` : `"${ref}"`;
        const text = workflow({ on, checkoutWith: `with:\n          persist-credentials: false\n          ref: ${quoted}` });
        const violations = checkApproved(text);
        assert.deepEqual(violations.map((v) => v.rule), ["privileged-trigger-checkout"]);
        assertViolation(violations, "privileged-trigger-checkout", ref);
      });
    }
  }

  const repositories = [
    ["PR head repo", "${{ github.event.pull_request.head.repo.full_name }}"],
    ["workflow_run head_repository", "${{ github.event.workflow_run.head_repository.full_name }}"],
  ];
  for (const [name, repository] of repositories) {
    it(`flags pull_request_target checking out the ${name}`, () => {
      const text = workflow({
        on: "on:\n  pull_request_target:",
        checkoutWith: `with:\n          persist-credentials: false\n          repository: "${repository}"`,
      });
      const violations = checkApproved(text);
      assert.deepEqual(violations.map((v) => v.rule), ["privileged-trigger-checkout"]);
      assertViolation(violations, "privileged-trigger-checkout", repository);
    });
  }

  it("flags a mixed-case actions/checkout reference", () => {
    const text = workflow({
      on: "on:\n  pull_request_target:",
      checkoutUses: `Actions/Checkout@${SHA} # v1.2.3`,
      checkoutWith: 'with:\n          persist-credentials: false\n          ref: "${{ github.head_ref }}"',
    });
    assert.deepEqual(approvedRulesOf(text), ["privileged-trigger-checkout"]);
  });

  it("flags every offending checkout step", () => {
    const bad = `- uses: actions/checkout@${SHA} # v1.2.3\n        with:\n          persist-credentials: false\n          ref: \${{ github.head_ref }}`;
    const text = workflow({
      on: "on:\n  pull_request_target:",
      checkoutWith: 'with:\n          persist-credentials: false\n          ref: "${{ github.head_ref }}"',
      steps: bad,
    });
    assert.deepEqual(approvedRulesOf(text), ["privileged-trigger-checkout", "privileged-trigger-checkout"]);
  });

  const allowed = [
    ["pull_request_target checking out the base (no ref)", { on: "on:\n  pull_request_target:" }],
    ["pull_request_target with a literal branch ref", { on: "on:\n  pull_request_target:", checkoutWith: "with:\n          persist-credentials: false\n          ref: main" }],
    ["pull_request_target with the base sha", { on: "on:\n  pull_request_target:", checkoutWith: 'with:\n          persist-credentials: false\n          ref: "${{ github.event.pull_request.base.sha }}"' }],
    ["workflow_run with no ref", { on: "on:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]" }],
    ["a pull_request workflow checking out the PR head", { on: "on:\n  pull_request:", checkoutWith: 'with:\n          persist-credentials: false\n          ref: "${{ github.event.pull_request.head.sha }}"' }],
    ["a push workflow checking out github.head_ref", { on: "on:\n  push:", checkoutWith: 'with:\n          persist-credentials: false\n          ref: "${{ github.head_ref }}"' }],
  ];
  for (const [name, options] of allowed) {
    it(`allows ${name}`, () => {
      assert.deepEqual(approvedRulesOf(workflow(options)), []);
    });
  }

  it("does not apply to a non-checkout step carrying a head ref", () => {
    const text = workflow({
      on: "on:\n  pull_request_target:",
      steps: `- uses: ./actions/local\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}`,
    });
    assert.deepEqual(approvedRulesOf(text), []);
  });
});

describe("privileged-trigger", () => {
  const PRT = "on:\n  pull_request_target:";
  const WR = "on:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]";

  it("the policy exports the privileged triggers and an empty owner-approved allowlist, against hard-coded expectations", () => {
    assert.deepEqual([...PRIVILEGED_TRIGGERS], EXPECTED_PRIVILEGED_TRIGGERS);
    assert.deepEqual([...PRIVILEGED_TRIGGER_ALLOWLIST], EXPECTED_PRIVILEGED_TRIGGER_ALLOWLIST);
  });

  const denied = [
    ["pull_request_target as a string", "on: pull_request_target", ["pull_request_target"]],
    ["workflow_run as a string", "on: workflow_run", ["workflow_run"]],
    ["pull_request_target in an array", "on: [pull_request_target]", ["pull_request_target"]],
    ["workflow_run in an array", "on: [workflow_run]", ["workflow_run"]],
    ["pull_request_target as a block list", "on:\n  - pull_request_target", ["pull_request_target"]],
    ["pull_request_target as a mapping key", PRT, ["pull_request_target"]],
    ["workflow_run as a mapping key", WR, ["workflow_run"]],
    ["pull_request_target as a mapping key with a null value", "on:\n  pull_request_target: null", ["pull_request_target"]],
    ["pull_request_target with configuration", "on:\n  pull_request_target:\n    types: [opened]", ["pull_request_target"]],
    ["pull_request_target mixed with push in an array", "on: [push, pull_request_target]", ["pull_request_target"]],
    ["pull_request_target mixed with pull_request in an array", "on: [pull_request, pull_request_target]", ["pull_request_target"]],
    ["workflow_run mixed with push and pull_request in a mapping", "on:\n  push:\n  pull_request:\n  workflow_run:\n    workflows: [CI]", ["workflow_run"]],
    ["pull_request_target mixed with workflow_dispatch in a mapping", "on:\n  workflow_dispatch:\n  pull_request_target:", ["pull_request_target"]],
    ["an upper-case string", "on: PULL_REQUEST_TARGET", ["pull_request_target"]],
    ["a mixed-case array entry", "on: [Push, Workflow_Run]", ["workflow_run"]],
    ["an upper-case mapping key", "on:\n  WORKFLOW_RUN:\n    workflows: [CI]", ["workflow_run"]],
    ["a mixed-case mapping key", "on:\n  Pull_Request_Target:", ["pull_request_target"]],
    ["both triggers in an array", "on: [workflow_run, pull_request_target]", ["pull_request_target", "workflow_run"]],
    ["both triggers in a mapping", "on:\n  workflow_run:\n  pull_request_target:", ["pull_request_target", "workflow_run"]],
    ["the same trigger spelled twice", "on: [pull_request_target, PULL_REQUEST_TARGET]", ["pull_request_target"]],
    ["a quoted \"on\" key", '"on":\n  pull_request_target:', ["pull_request_target"]],
    ["a single-quoted 'on' key", "'on': workflow_run", ["workflow_run"]],
    ["a trigger reached through a YAML alias as the whole value", "x-trigger: &t pull_request_target\non: *t", ["pull_request_target"]],
    ["a trigger reached through a YAML alias inside an array", "x-trigger: &t workflow_run\non: [push, *t]", ["workflow_run"]],
    ["a trigger reached through a YAML alias as a mapping key", "x-trigger: &t pull_request_target\non:\n  *t :", ["pull_request_target"]],
    ["a mapping reached through a YAML alias", "x-on: &o\n  workflow_run:\n    workflows: [CI]\non: *o", ["workflow_run"]],
    ["a string with surrounding whitespace", 'on: " Pull_Request_Target "', ["pull_request_target"]],
    ["a flow list entry with surrounding whitespace", 'on: [push, " Pull_Request_Target "]', ["pull_request_target"]],
    ["a block list entry with surrounding tab and space", 'on:\n  - "\t workflow_run \t"', ["workflow_run"]],
    ["a mapping key with surrounding whitespace", 'on:\n  " Pull_Request_Target ":', ["pull_request_target"]],
    ["a mapping key with surrounding whitespace and configuration", 'on:\n  "  WORKFLOW_RUN ":\n    workflows: [CI]', ["workflow_run"]],
  ];
  for (const [name, on, expected] of denied) {
    it(`denies ${name}`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ on }));
      assert.deepEqual(violations.map((v) => v.rule), expected.map(() => "privileged-trigger"), JSON.stringify(violations));
      expected.forEach((trigger, index) => {
        const { message, file } = violations[index];
        assert.equal(file, "fixture.yml");
        assert.ok(message.includes(`"${trigger}"`), message);
        assert.ok(message.includes("fixture.yml"), message);
        assert.ok(message.includes('"pull_request"') && message.includes("no secrets, read-only token for forks"), message);
        assert.ok(message.includes("owner") && message.includes("PRIVILEGED_TRIGGER_ALLOWLIST"), message);
      });
    });
  }

  it("names the workflow as it was given, including a directory", () => {
    const [violation] = checkWorkflow(".github/workflows/deploy.yml", workflow({ on: PRT }));
    assert.equal(violation.file, ".github/workflows/deploy.yml");
    assert.ok(violation.message.includes(".github/workflows/deploy.yml"), violation.message);
  });

  const unprivileged = [
    ["pull_request as a string", "on: pull_request"],
    ["push as a string", "on: push"],
    ["workflow_dispatch as a string", "on: workflow_dispatch"],
    ["schedule", "on:\n  schedule:\n    - cron: '0 0 * * 1'"],
    ["workflow_call", "on:\n  workflow_call:"],
    ["workflow_call as a string", "on: workflow_call"],
    ["pull_request in a mapping", "on:\n  pull_request:\n    types: [opened]"],
    ["an array of unprivileged triggers", "on: [push, pull_request, workflow_dispatch]"],
    ["a mapping of unprivileged triggers", "on:\n  push:\n    branches: [main]\n  pull_request:\n  workflow_dispatch:\n  schedule:\n    - cron: '0 0 * * 1'"],
    ["a trigger that merely contains a privileged name", "on: [pull_request_target_x, my_workflow_run, workflow_runs]"],
    ["a trigger-looking value that is not a trigger key", "on:\n  workflow_dispatch:\n    inputs:\n      workflow_run:\n        description: pull_request_target\n        type: string"],
    ["a filter value naming a privileged trigger", "on:\n  push:\n    branches: [pull_request_target, workflow_run]"],
    ["a quoted \"on\" key with an unprivileged trigger", '"on":\n  push:'],
  ];
  for (const [name, on] of unprivileged) {
    it(`allows ${name}`, () => {
      assert.deepEqual(rulesOf(workflow({ on })), []);
    });
  }

  it("does not read a job or step that merely mentions pull_request_target or workflow_run as a trigger", () => {
    const text = workflow({
      jobExtra: "# pull_request_target workflow_run\n    if: github.event_name != 'pull_request_target'",
      steps: `${runScript("echo pull_request_target workflow_run", { name: "pull_request_target workflow_run" })}`,
    });
    assert.deepEqual(rulesOf(text), []);
  });

  // One plausible configuration block per trigger (a trigger without real
  // filters gets an empty mapping), so the mapping-with-configuration form is
  // exercised for every denied trigger.
  const CONFIGURED = {
    pull_request_target: "types: [opened]",
    workflow_run: "workflows: [CI]\n    types: [completed]",
    issue_comment: "types: [created]",
    issues: "types: [opened]",
    discussion: "types: [created]",
    discussion_comment: "types: [created]",
    pull_request_review: "types: [submitted]",
    pull_request_review_comment: "types: [created]",
    repository_dispatch: "types: [deploy]",
    gollum: "{}",
    fork: "{}",
    watch: "types: [started]",
  };
  const mixedCase = (trigger) => trigger.split("_").map((word) => `${word[0].toUpperCase()}${word.slice(1)}`).join("_");

  describe("every denied trigger, in every form", () => {
    it("has a configuration block for exactly the expected triggers", () => {
      assert.deepEqual(Object.keys(CONFIGURED), EXPECTED_PRIVILEGED_TRIGGERS);
    });

    for (const trigger of EXPECTED_PRIVILEGED_TRIGGERS) {
      const configured = CONFIGURED[trigger].startsWith("{") ? ` ${CONFIGURED[trigger]}` : `\n    ${CONFIGURED[trigger]}`;
      const forms = [
        ["a string", `on: ${trigger}`],
        ["a flow list", `on: [${trigger}]`],
        ["a block list", `on:\n  - ${trigger}`],
        ["a mapping key with a null value", `on:\n  ${trigger}:`],
        ["a mapping key with configuration", `on:\n  ${trigger}:${configured}`],
        ["a mixed-case spelling", `on: ${mixedCase(trigger)}`],
        ["a mixed-case mapping key", `on:\n  ${mixedCase(trigger)}:`],
        ["a flow list mixed with an allowed trigger", `on: [push, ${trigger}]`],
      ];
      for (const [form, on] of forms) {
        it(`denies ${trigger} as ${form}, once, naming it`, () => {
          assert.notEqual(mixedCase(trigger), trigger);
          const violations = checkWorkflow("fixture.yml", workflow({ on }));
          assert.deepEqual(violations.map((v) => v.rule), ["privileged-trigger"], JSON.stringify(violations));
          const { message, file } = violations[0];
          assert.equal(file, "fixture.yml");
          assert.ok(message.includes(`"${trigger}"`), message);
          assert.ok(message.includes("fixture.yml"), message);
          assert.ok(message.includes('"pull_request"') && message.includes("no secrets, read-only token for forks"), message);
          assert.ok(message.includes("owner") && message.includes("PRIVILEGED_TRIGGER_ALLOWLIST"), message);
        });
      }

      it(`permits ${trigger} for a file whose base name is allowlisted`, () => {
        assert.deepEqual(checkWorkflow("approved.yml", workflow({ on: `on: [${trigger}]` }), { privilegedAllowlist: ["approved.yml"] }), []);
      });

      it(`flags gh pr checkout in an allowlisted ${trigger} workflow`, () => {
        const text = workflow({ on: `on: [${trigger}]`, steps: runScript("gh pr checkout 1", { name: "fetch" }) });
        const violations = checkWorkflow("approved.yml", text, { privilegedAllowlist: ["approved.yml"] });
        assert.deepEqual(violations.map((v) => v.rule), ["privileged-trigger-checkout"]);
        assertViolation(violations, "privileged-trigger-checkout", "in a workflow with a privileged trigger");
      });
    }

    it("reports several denied triggers once each, in PRIVILEGED_TRIGGERS order", () => {
      const violations = checkWorkflow("fixture.yml", workflow({ on: "on: [watch, issues, workflow_run, fork, pull_request_target, issues]" }));
      assert.deepEqual(violations.map((v) => v.rule), ["privileged-trigger", "privileged-trigger", "privileged-trigger", "privileged-trigger", "privileged-trigger"]);
      assert.deepEqual(violations.map((v) => /"([a-z_]+)"/.exec(v.message)[1]), ["pull_request_target", "workflow_run", "issues", "fork", "watch"]);
    });

    for (const name of ["issues_x", "my_fork", "watching", "issue_comments", "discussions", "forks", "gollum_page"]) {
      it(`allows ${name}, which merely contains a denied name`, () => {
        assert.deepEqual(rulesOf(workflow({ on: `on: [${name}]` })), []);
      });
    }

    for (const trigger of ["pull_request", "push", "workflow_dispatch", "workflow_call", "schedule", "merge_group", "check_run", "status"]) {
      it(`allows ${trigger}`, () => {
        assert.deepEqual(rulesOf(workflow({ on: `on:\n  ${trigger}:` })), []);
        assert.deepEqual(rulesOf(workflow({ on: `on: [${trigger}]` })), []);
      });
    }
  });

  describe("YAML merge keys in on", () => {
    const BASE = "x-base: &base\n  pull_request_target:\n";
    const rulesOfOn = (on, options) => checkWorkflow("fixture.yml", workflow({ on }), options).map((v) => v.rule);

    it("flags a merge key alone, telling the author to spell the triggers out", () => {
      const violations = checkWorkflow("fixture.yml", workflow({ on: "x-base: &base\n  pull_request:\non:\n  <<: *base" }));
      assert.deepEqual(violations.map((v) => v.rule), ["on-merge-key"]);
      assert.equal(violations[0].file, "fixture.yml");
      assert.ok(violations[0].message.includes("fixture.yml"), violations[0].message);
      assert.ok(violations[0].message.includes("spell the triggers out"), violations[0].message);
      assert.ok(violations[0].message.includes("no merge keys"), violations[0].message);
    });

    it("flags a merge of an unprivileged mapping with on-merge-key only", () => {
      assert.deepEqual(rulesOfOn("x-base: &base\n  pull_request:\non:\n  <<: *base\n  push:"), ["on-merge-key"]);
    });

    it("evaluates the triggers a merge contributes: on-merge-key and privileged-trigger", () => {
      const violations = checkWorkflow("fixture.yml", workflow({ on: `${BASE}on:\n  <<: *base\n  push:` }));
      assert.deepEqual(violations.map((v) => v.rule), ["on-merge-key", "privileged-trigger"]);
      assert.ok(violations[1].message.includes('"pull_request_target"'), violations[1].message);
    });

    it("evaluates a list of merged aliases", () => {
      const on = "x-a: &a\n  pull_request_target:\nx-b: &b\n  issues:\n    types: [opened]\non:\n  <<: [*a, *b]\n  push:";
      const violations = checkWorkflow("fixture.yml", workflow({ on }));
      assert.deepEqual(violations.map((v) => v.rule), ["on-merge-key", "privileged-trigger", "privileged-trigger"]);
      assert.deepEqual(violations.slice(1).map((v) => /"([a-z_]+)"/.exec(v.message)[1]), ["pull_request_target", "issues"]);
    });

    it("evaluates an inline merged mapping", () => {
      assert.deepEqual(rulesOfOn("on:\n  <<: {workflow_run: null}"), ["on-merge-key", "privileged-trigger"]);
    });

    it("evaluates a merge reached through an alias for the whole on mapping, and nested merges", () => {
      const on = "x-inner: &inner\n  fork:\nx-on: &o\n  <<: *inner\n  push:\non: *o";
      assert.deepEqual(rulesOfOn(on), ["on-merge-key", "privileged-trigger"]);
    });

    it("does not loop on an alias cycle in a merge", () => {
      assert.deepEqual(rulesOfOn("on: &o\n  push:\n  <<: *o"), ["on-merge-key"]);
    });

    it("the checkout rule sees the triggers a merge contributes", () => {
      const text = workflow({ on: `${BASE}on:\n  <<: *base\n  push:`, steps: runScript("gh pr checkout 1", { name: "fetch" }) });
      const rules = checkWorkflow("approved.yml", text, { privilegedAllowlist: ["approved.yml"] }).map((v) => v.rule);
      assert.deepEqual(rules, ["on-merge-key", "privileged-trigger-checkout"]);
    });

    it("an allowlist does not exempt a merge key", () => {
      const text = workflow({ on: `${BASE}on:\n  <<: *base` });
      assert.deepEqual(checkWorkflow("approved.yml", text, { privilegedAllowlist: ["approved.yml"] }).map((v) => v.rule), ["on-merge-key"]);
    });

    it("does not flag a merge key elsewhere (a job env)", () => {
      const text = workflow({ on: "x-env: &e\n  A: b\non: push", jobExtra: "env:\n      <<: *e" });
      assert.deepEqual(rulesOf(text), []);
    });

    it("does not flag a trigger named like a merge key's neighbours", () => {
      assert.deepEqual(rulesOfOn("on:\n  push:\n  pull_request:"), []);
    });
  });

  describe("owner-approved allowlist", () => {
    const check = (file, on, privilegedAllowlist) => checkWorkflow(file, workflow({ on }), { privilegedAllowlist });
    const rulesFor = (...args) => check(...args).map((v) => v.rule);

    it("is empty by default: with no option the trigger is denied", () => {
      assert.deepEqual(rulesOf(workflow({ on: PRT })), ["privileged-trigger"]);
    });

    it("is empty by default: an options object without an allowlist still denies", () => {
      assert.deepEqual(checkWorkflow("fixture.yml", workflow({ on: PRT }), {}).map((v) => v.rule), ["privileged-trigger"]);
    });

    it("an explicitly empty allowlist denies", () => {
      assert.deepEqual(rulesFor("fixture.yml", PRT, []), ["privileged-trigger"]);
    });

    for (const [name, on] of [["pull_request_target", PRT], ["workflow_run", WR], ["both triggers", "on: [pull_request_target, workflow_run]"]]) {
      it(`permits ${name} for a file whose name is allowlisted`, () => {
        assert.deepEqual(rulesFor("approved.yml", on, ["approved.yml"]), []);
      });
    }

    it("still flags a different file name that is not allowlisted", () => {
      assert.deepEqual(rulesFor("other.yml", PRT, ["approved.yml"]), ["privileged-trigger"]);
    });

    it("does not match by prefix, suffix or case", () => {
      for (const file of ["approved.yml.bak", "my-approved.yml", "approved.yaml", "Approved.yml"]) {
        assert.deepEqual(rulesFor(file, PRT, ["approved.yml"]), ["privileged-trigger"], file);
      }
    });

    it("matches by base name: a path to an allowlisted file behaves like the bare name", () => {
      assert.deepEqual(rulesFor(".github/workflows/approved.yml", PRT, ["approved.yml"]), []);
      assert.deepEqual(rulesFor("approved.yml", PRT, ["approved.yml"]), []);
      assert.deepEqual(rulesFor(".github/workflows/other.yml", PRT, ["approved.yml"]), ["privileged-trigger"]);
      assert.deepEqual(rulesFor("other.yml", PRT, ["approved.yml"]), ["privileged-trigger"]);
    });

    it("an allowlist entry that is a path, not a base name, never matches", () => {
      assert.deepEqual(rulesFor("approved.yml", PRT, [".github/workflows/approved.yml"]), ["privileged-trigger"]);
      assert.deepEqual(rulesFor(".github/workflows/approved.yml", PRT, [".github/workflows/approved.yml"]), ["privileged-trigger"]);
    });

    it("the allowlist does not exempt a workflow from the other rules", () => {
      const text = workflow({ on: PRT, checkoutUses: "actions/checkout@v7" });
      assert.deepEqual(checkWorkflow("approved.yml", text, { privilegedAllowlist: ["approved.yml"] }).map((v) => v.rule), ["unpinned-action"]);
    });

    it("an allowlisted workflow is STILL flagged for checking out PR-controlled code", () => {
      const text = workflow({
        on: PRT,
        checkoutWith: 'with:\n          persist-credentials: false\n          ref: "${{ github.event.pull_request.head.sha }}"',
        steps: runScript("gh pr checkout 1", { name: "fetch" }),
      });
      const violations = checkWorkflow("approved.yml", text, { privilegedAllowlist: ["approved.yml"] });
      assert.deepEqual(violations.map((v) => v.rule), ["privileged-trigger-checkout", "privileged-trigger-checkout"]);
    });

    it("the same workflow under a name that is not allowlisted gets the trigger violation too", () => {
      const text = workflow({
        on: PRT,
        checkoutWith: 'with:\n          persist-credentials: false\n          ref: "${{ github.event.pull_request.head.sha }}"',
      });
      const violations = checkWorkflow("other.yml", text, { privilegedAllowlist: ["approved.yml"] });
      assert.deepEqual(violations.map((v) => v.rule).sort(), ["privileged-trigger", "privileged-trigger-checkout"]);
    });

    it("the checkout rules apply to an upper-case spelling of the trigger as well", () => {
      const text = workflow({
        on: "on: WORKFLOW_RUN",
        checkoutWith: 'with:\n          persist-credentials: false\n          ref: "${{ github.event.workflow_run.head_sha }}"',
      });
      assert.deepEqual(checkWorkflow("approved.yml", text, { privilegedAllowlist: ["approved.yml"] }).map((v) => v.rule), ["privileged-trigger-checkout"]);
    });
  });
});

describe("checkout-persist-credentials", () => {
  const bad = [
    ["no with block", ""],
    ["a with block lacking the key", "with:\n          fetch-depth: 0"],
    ["persist-credentials: true", "with:\n          persist-credentials: true"],
    ["persist-credentials: 'true'", "with:\n          persist-credentials: 'true'"],
    ["an expression", 'with:\n          persist-credentials: "${{ inputs.x }}"'],
  ];
  for (const [name, checkoutWith] of bad) {
    it(`flags ${name}`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ checkoutWith }));
      assert.deepEqual(violations.map((v) => v.rule), ["checkout-persist-credentials"]);
      assertViolation(violations, "checkout-persist-credentials", "persist-credentials: false");
    });
  }

  it("flags a mixed-case actions/checkout reference", () => {
    assert.deepEqual(rulesOf(workflow({ checkoutUses: `Actions/Checkout@${SHA} # v1.2.3`, checkoutWith: "" })), ["checkout-persist-credentials"]);
  });

  it("accepts the boolean false", () => {
    assert.deepEqual(rulesOf(workflow({ checkoutWith: "with:\n          persist-credentials: false" })), []);
  });

  it("accepts the string 'false' (action inputs are strings)", () => {
    assert.deepEqual(rulesOf(workflow({ checkoutWith: "with:\n          persist-credentials: 'false'" })), []);
  });

  const notCheckouts = [
    ["a third-party action whose name ends in checkout", `evil/my-checkout@${SHA}`],
    ["an action whose name merely starts with actions/checkout", `actions/checkoutx@${SHA}`],
    ["a reference that only contains actions/checkout@", `evil/actions/checkout@${SHA}`],
  ];
  for (const [name, ref] of notCheckouts) {
    it(`does not treat ${name} as a checkout`, () => {
      assert.deepEqual(rulesOf(workflow({ checkoutUses: `${ref} # v1`, checkoutWith: "" })), []);
    });
  }

  it("does not apply to other actions", () => {
    assert.deepEqual(rulesOf(workflow({ checkoutUses: `actions/setup-node@${SHA} # v1.2.3`, checkoutWith: "" })), []);
  });
});

describe("secrets-inherit", () => {
  const call = (secrets) =>
    workflow().replace(
      "jobs:",
      `jobs:\n  call:\n    permissions:\n      contents: read\n    uses: ./.github/workflows/x.yml\n    ${secrets}`,
    );

  it("flags secrets: inherit on a reusable-workflow job", () => {
    const violations = checkWorkflow("fixture.yml", call("secrets: inherit"));
    assert.deepEqual(violations.map((v) => v.rule), ["secrets-inherit"]);
    assertViolation(violations, "secrets-inherit", '"call"');
  });

  it("allows explicitly passed secrets", () => {
    assert.deepEqual(rulesOf(call("secrets:\n      TOKEN: ${{ secrets.TOKEN }}")), []);
  });

  it("allows a reusable-workflow job with no secrets key", () => {
    assert.deepEqual(rulesOf(call("")), []);
  });
});

describe("non-github-hosted-runner", () => {
  const bad = [
    ["self-hosted", "self-hosted"],
    ["a self-hosted label list", "[self-hosted, linux]"],
    ["a hosted label next to self-hosted", "[ubuntu-latest, self-hosted]"],
    ["a custom label", "my-runner"],
    ["a runner group object", "{group: big, labels: [x]}"],
    ["an expression", "${{ matrix.os }}"],
    ["a bare os name", "ubuntu"],
    ["a custom suffix", "ubuntu-latest-custom"],
    ["an empty list", "[]"],
    ["a hosted name embedded in a custom label", "my-ubuntu-latest"],
    ["a dangling dash", "ubuntu-"],
    ["a missing major version", "ubuntu-.04"],
    ["a dangling dot", "ubuntu-22."],
    ["a dangling suffix dash", "ubuntu-latest-"],
    ["a dangling dash after a suffix", "ubuntu-latest-arm-"],
    ["a doubled dash", "ubuntu-latest--large"],
    ["a nested label list", "[[ubuntu-latest]]"],
    ["ubuntu-slim with a suffix", "ubuntu-slim-large"],
    ["a matrix expression with no strategy", "${{ matrix.os }}"],
    ["text before a matrix expression", "ubuntu-${{ matrix.os }}"],
    ["text after a matrix expression", "${{ matrix.os }}-large"],
  ];
  for (const [name, runsOn] of bad) {
    it(`flags ${name} (${runsOn})`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ runsOn }));
      assert.deepEqual(violations.map((v) => v.rule), ["non-github-hosted-runner"]);
      assertViolation(violations, "non-github-hosted-runner", '"build"');
    });
  }

  const good = [
    "ubuntu-latest",
    "ubuntu-24.04",
    "ubuntu-22.04-arm",
    "windows-latest",
    "macos-14",
    "macos-latest-xlarge",
    "ubuntu-latest-large",
    "macos-13-intel",
    "windows-latest-arm64",
    "ubuntu-slim",
    "ubuntu-latest-arm-large",
    "macos-latest-xlarge-intel",
    "ubuntu-22.04-arm64-large",
    "Ubuntu-Latest",
    "[ubuntu-latest]",
    "[ubuntu-latest, macos-latest]",
  ];
  for (const runsOn of good) {
    it(`allows ${runsOn}`, () => {
      assert.deepEqual(rulesOf(workflow({ runsOn })), []);
    });
  }

  const matrixJob = (strategy, runsOn = "${{ matrix.os }}") => workflow({ runsOn, jobExtra: strategy });

  it("resolves runs-on: ${{ matrix.os }} against literal matrix values and accepts hosted ones", () => {
    const text = matrixJob("strategy:\n      matrix:\n        os: [ubuntu-latest, macos-14, ubuntu-slim]");
    assert.deepEqual(rulesOf(text), []);
  });

  it("rejects a self-hosted label hiding in the matrix values", () => {
    const text = matrixJob("strategy:\n      matrix:\n        os: [ubuntu-latest, self-hosted]");
    const violations = checkWorkflow("fixture.yml", text);
    assert.deepEqual(violations.map((v) => v.rule), ["non-github-hosted-runner"]);
    assertViolation(violations, "non-github-hosted-runner", "self-hosted");
  });

  it("resolves matrix include entries too", () => {
    const ok = matrixJob("strategy:\n      matrix:\n        include:\n          - os: ubuntu-latest\n          - os: windows-latest");
    assert.deepEqual(rulesOf(ok), []);
    const bad = matrixJob("strategy:\n      matrix:\n        include:\n          - os: ubuntu-latest\n          - os: my-box");
    assertViolation(checkWorkflow("fixture.yml", bad), "non-github-hosted-runner", "my-box");
  });

  it("ignores include entries that lack the key, or that are not mappings", () => {
    const text = matrixJob("strategy:\n      matrix:\n        include:\n          - os: ubuntu-latest\n          - arch: arm\n          -\n          - stray");
    assert.deepEqual(rulesOf(text), []);
  });

  it("resolves both the matrix list and include values together", () => {
    const text = matrixJob("strategy:\n      matrix:\n        os: [ubuntu-latest]\n        include:\n          - os: my-box");
    assertViolation(checkWorkflow("fixture.yml", text), "non-github-hosted-runner", "my-box");
  });

  it("does not treat text around a matrix expression as a matrix reference", () => {
    const strategy = "strategy:\n      matrix:\n        os: [ubuntu-latest]";
    for (const runsOn of ["ubuntu-${{ matrix.os }}", "${{ matrix.os }}-large"]) {
      const violations = checkWorkflow("fixture.yml", matrixJob(strategy, runsOn));
      assertViolation(violations, "non-github-hosted-runner", "runs on");
      assert.ok(!violations[0].message.includes("cannot be resolved"), violations[0].message);
    }
  });

  it("does not treat an empty matrix key as a matrix reference", () => {
    const violations = checkWorkflow("fixture.yml", matrixJob("strategy:\n      matrix:\n        os: [ubuntu-latest]", "${{ matrix. }}"));
    assertViolation(violations, "non-github-hosted-runner", "runs on");
    assert.ok(!violations[0].message.includes("cannot be resolved"), violations[0].message);
  });

  it("rejects a matrix key that has no literal values, with a clear message", () => {
    const text = matrixJob("strategy:\n      matrix:\n        other: [a]");
    const violations = checkWorkflow("fixture.yml", text);
    assert.deepEqual(violations.map((v) => v.rule), ["non-github-hosted-runner"]);
    assertViolation(violations, "non-github-hosted-runner", "cannot be resolved to literal labels");
    assertViolation(violations, "non-github-hosted-runner", "declare strategy.matrix.os as a literal list");
  });

  it("rejects a matrix defined by an expression (fromJSON)", () => {
    const text = matrixJob("strategy:\n      matrix: ${{ fromJSON(needs.x.outputs.m) }}");
    assertViolation(checkWorkflow("fixture.yml", text), "non-github-hosted-runner", "cannot be resolved to literal labels");
  });

  it("rejects a matrix key whose value is not a list", () => {
    const text = matrixJob("strategy:\n      matrix:\n        os: ubuntu-latest");
    assertViolation(checkWorkflow("fixture.yml", text), "non-github-hosted-runner", "cannot be resolved to literal labels");
  });

  it("rejects a matrix value that is itself an expression", () => {
    const text = matrixJob("strategy:\n      matrix:\n        os: ['${{ inputs.os }}']");
    assert.ok(rulesOf(text).includes("non-github-hosted-runner"));
  });

  it("resolves a matrix expression inside a runs-on list", () => {
    const text = matrixJob("strategy:\n      matrix:\n        os: [ubuntu-latest]", '["${{ matrix.os }}", macos-14]');
    assert.deepEqual(rulesOf(text), []);
  });

  it("tolerates spacing inside the matrix expression", () => {
    const text = matrixJob("strategy:\n      matrix:\n        os: [ubuntu-latest]", "${{matrix.os}}");
    assert.deepEqual(rulesOf(text), []);
  });

  it("skips a reusable-workflow job (no runs-on)", () => {
    const text = workflow().replace("jobs:", "jobs:\n  call:\n    permissions:\n      contents: read\n    uses: ./.github/workflows/x.yml");
    assert.deepEqual(rulesOf(text), []);
  });
});

describe("curl-insecure", () => {
  const bad = [
    ["no hardening flags", "curl -fsSL https://example.invalid/x"],
    ["only --proto", "curl --proto '=https' -fsSL https://example.invalid/x"],
    ["only --tlsv1.2", "curl --tlsv1.2 -fsSL https://example.invalid/x"],
    ["a wrong proto", "curl --proto '=http' --tlsv1.2 -fsSL http://example.invalid/x"],
    ["a command substitution", "x=$(curl -fsSL https://example.invalid/x)"],
    ["a pipeline", "echo a | curl -fsSL -d @- https://example.invalid/x"],
    ["a later command", "cd /tmp && curl -fsSL https://example.invalid/x"],
    ["a continuation line missing flags", "curl -fsSL \\\n  -o out https://example.invalid/x"],
    ["a command after a semicolon", "cd /tmp; curl -fsSL https://example.invalid/x"],
    ["a subshell", "(curl -fsSL https://example.invalid/x)"],
    ["backticks", "x=`curl -fsSL https://example.invalid/x`"],
    ["an environment prefix with a long name", "FOO_BAR=1 curl -fsSL https://example.invalid/x"],
    ["an environment prefix with an empty value", "FOO= curl -fsSL https://example.invalid/x"],
    ["an environment prefix followed by two spaces", "FOO=1  curl -fsSL https://example.invalid/x"],
    ["an absolute path", "/usr/bin/curl -fsSL https://example.invalid/x"],
    ["a bare curl", "curl"],
    ["curl on a later line of the script", "echo start\ncurl -fsSL https://example.invalid/x"],
    ["a misspelled --proto=https", "curl --proto=https --tlsv1.2 -fsSL https://example.invalid/x"],
    ["a longer proto value", "curl --proto '=httpsx' --tlsv1.2 -fsSL https://example.invalid/x"],
    ["a longer tls flag", "curl --proto '=https' --tlsv1.20 -fsSL https://example.invalid/x"],
    ["two environment prefixes", "A=1 B=2 curl -fsSL https://example.invalid/x"],
    ["--proto without the = (https)", "curl --proto https --tlsv1.2 -fsSL https://example.invalid/x"],
    ["--proto with a + instead of =", "curl --proto +https --tlsv1.2 -fsSL https://example.invalid/x"],
    ["--tlsv1.0", "curl --proto '=https' --tlsv1.0 -fsSL https://example.invalid/x"],
    ["--tlsv1.1", "curl --proto '=https' --tlsv1.1 -fsSL https://example.invalid/x"],
    ["--tlsv1.4", "curl --proto '=https' --tlsv1.4 -fsSL https://example.invalid/x"],
    ["--tlsv1x2", "curl --proto '=https' --tlsv1x2 -fsSL https://example.invalid/x"],
  ];
  for (const [name, script] of bad) {
    it(`flags curl with ${name}`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ steps: runScript(script, { name: "download" }) }));
      assert.deepEqual(violations.map((v) => v.rule), ["curl-insecure"]);
      assertViolation(violations, "curl-insecure", '"download"');
    });
  }

  const good = [
    ["both flags", "curl --proto '=https' --tlsv1.2 -fsSL https://example.invalid/x"],
    ["double-quoted proto", 'curl --proto "=https" --tlsv1.2 -fsSL https://example.invalid/x'],
    ["unquoted proto", "curl --proto =https --tlsv1.2 -fsSL https://example.invalid/x"],
    ["tlsv1.3", "curl --proto '=https' --tlsv1.3 -fsSL https://example.invalid/x"],
    ["flags on a continuation line", "curl -fsSL \\\n  --proto '=https' --tlsv1.2 \\\n  -o out https://example.invalid/x"],
    ["no curl at all", "echo hello"],
    ["curl as a word in text", "echo curl is great"],
    ["a variable named like curl", "curlish=1"],
    ["--proto at the very end of the command", "curl --tlsv1.2 -fsSL --proto '=https'"],
    ["--tlsv1.2 at the very end of the command", "curl --proto '=https' -fsSL --tlsv1.2"],
    ["two spaces after --proto", "curl --proto  '=https' --tlsv1.2 -fsSL https://example.invalid/x"],
    ["a continuation right after the last flag", "curl --proto '=https' --tlsv1.2\\\n  -fsSL https://example.invalid/x"],
    ["a continuation right after --proto", "curl --proto '=https'\\\n  --tlsv1.2 https://example.invalid/x"],
    ["a word=value token that is not an assignment", "=1 curl -fsSL https://example.invalid/x"],
    ["an assignment glued to a word", "FOO=1curl -fsSL https://example.invalid/x"],
  ];
  for (const [name, script] of good) {
    it(`allows ${name}`, () => {
      assert.deepEqual(rulesOf(workflow({ steps: runScript(script) })), []);
    });
  }
});

describe("actionlint-paths-filter", () => {
  const filtered = [
    ["paths under pull_request", "on:\n  pull_request:\n    paths:\n      - '.github/workflows/**'"],
    ["paths-ignore under pull_request", "on:\n  pull_request:\n    paths-ignore:\n      - 'docs/**'"],
    ["paths under push", "on:\n  push:\n    branches: [main]\n    paths:\n      - '.github/**'"],
    ["paths-ignore under push", "on:\n  push:\n    paths-ignore:\n      - '**.md'"],
  ];
  for (const [name, on] of filtered) {
    it(`actionlint.yml with ${name} is flagged`, () => {
      const violations = checkWorkflow("actionlint.yml", workflow({ on }));
      assert.deepEqual(violations.map((v) => v.rule), ["actionlint-paths-filter"]);
      assert.equal(violations[0].file, "actionlint.yml");
    });

    it(`the same trigger in ci.yml is allowed (${name})`, () => {
      assert.deepEqual(rulesOf(workflow({ on }), "ci.yml"), []);
    });
  }

  it("names the trigger and the filter key", () => {
    const [violation] = checkWorkflow("actionlint.yml", workflow({ on: "on:\n  push:\n    paths-ignore:\n      - x" }));
    assert.ok(violation.message.includes('"push"') && violation.message.includes('"paths-ignore"'), violation.message);
  });

  it("reports every filter on every trigger", () => {
    const on = "on:\n  pull_request:\n    paths: [a]\n    paths-ignore: [b]\n  push:\n    paths: [c]";
    assert.equal(rulesOf(workflow({ on }), "actionlint.yml").length, 3);
  });

  it("matches the file by base name", () => {
    const on = "on:\n  pull_request:\n    paths: [a]";
    assert.deepEqual(rulesOf(workflow({ on }), ".github/workflows/actionlint.yml"), ["actionlint-paths-filter"]);
  });

  it("allows an unfiltered actionlint.yml (mapping and string triggers)", () => {
    assert.deepEqual(rulesOf(workflow({ on: "on:\n  pull_request:\n  push:\n    branches: [main]" }), "actionlint.yml"), []);
    assert.deepEqual(rulesOf(workflow({ on: "on: pull_request" }), "actionlint.yml"), []);
    assert.deepEqual(rulesOf(workflow({ on: "on: [push, pull_request]" }), "actionlint.yml"), []);
  });
});

describe("checkWorkflow input handling", () => {
  it("fails loudly, naming the file, on invalid YAML", () => {
    assert.throws(() => checkWorkflow("broken.yml", "jobs: [unclosed"), /broken\.yml: invalid YAML/);
  });

  it("fails loudly on a workflow without a jobs mapping", () => {
    assert.throws(() => checkWorkflow("empty.yml", "name: nothing\n"), /empty\.yml: workflow has no jobs mapping/);
  });

  it("fails loudly when jobs is not a mapping", () => {
    assert.throws(() => checkWorkflow("list.yml", "jobs:\n  - a\n"), /list\.yml: workflow has no jobs mapping/);
  });

  it("fails loudly on an empty document", () => {
    assert.throws(() => checkWorkflow("blank.yml", ""), /blank\.yml: workflow has no jobs mapping/);
  });

  // A workflow without a readable trigger must never read as "no privileged trigger".
  const noReadableTrigger = [
    ["no on key", ""],
    ["a null on", "on:\n"],
    ["an explicit null on", "on: null\n"],
    ["a number on", "on: 7\n"],
    ["a boolean on", "on: true\n"],
    ["an empty list", "on: []\n"],
    ["an empty mapping", "on: {}\n"],
    ["an empty string", 'on: ""\n'],
    ["a whitespace-only string", 'on: "   "\n'],
    ["a merge of nothing into an otherwise empty mapping", "on:\n  <<: []\n"],
    ["a merge of an empty mapping (no trigger name after merge keys are expanded)", "on:\n  <<: {}\n"],
    ["a mapping with a blank key", 'on:\n  "":\n'],
    ["a mapping with a whitespace-only key", 'on:\n  "  ":\n'],
  ];
  for (const [name, on] of noReadableTrigger) {
    it(`fails loudly, naming the file, on ${name}`, () => {
      const text = `name: x\n${on}permissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n`;
      assert.throws(() => checkWorkflow("trigger.yml", text), /trigger\.yml: workflow has no readable "on" trigger \(string, list or mapping\)/);
    });
  }

  // A list entry that is not a non-empty string used to be String()-coerced, so
  // [{pull_request_target: null}] became "[object Object]" and hid the trigger.
  const badListEntries = [
    ["a number", "on: [push, 7]\n"],
    ["a boolean", "on: [push, true]\n"],
    ["a null", "on: [push, null]\n"],
    ["an empty string", 'on: [push, ""]\n'],
    ["a mapping", "on: [{pull_request_target: null}]\n"],
    ["a nested list", "on: [[pull_request_target]]\n"],
    ["a null in a block list", "on:\n  - push\n  -\n"],
  ];
  for (const [name, on] of badListEntries) {
    it(`fails loudly, naming the file, on a list entry that is ${name}`, () => {
      const text = `name: x\n${on}permissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n`;
      assert.throws(() => checkWorkflow("trigger.yml", text), /trigger\.yml: /);
    });
  }

  it("says which on shape was unreadable for a list entry", () => {
    const text = "name: x\non: [{pull_request_target: null}]\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n";
    assert.throws(() => checkWorkflow("trigger.yml", text), /trigger\.yml: workflow "on" list holds an entry that is not a non-empty string/);
  });

  for (const [name, value] of [["a scalar", "5"], ["null", ""], ["a list holding a scalar", "[5]"], ["a string", "text"]]) {
    it(`fails loudly, naming the file, on a merge key holding ${name}`, () => {
      const text = `name: x\non:\n  push:\n  <<: ${value}\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n`;
      assert.throws(() => checkWorkflow("trigger.yml", text), /trigger\.yml: workflow "on" merge key "<<" must hold a mapping or a list of mappings/);
    });
  }

  it("tolerates a null job (an empty mapping value)", () => {
    const text = "name: x\non: push\npermissions: {}\njobs:\n  a:\n";
    assert.deepEqual(checkWorkflow("fixture.yml", text), []);
  });

  it("tolerates a job with no steps", () => {
    const text = "name: x\non: push\npermissions: {}\njobs:\n  a:\n    runs-on: ubuntu-latest\n";
    assert.deepEqual(checkWorkflow("fixture.yml", text), []);
  });
});

describe("unpinned-container-image", () => {
  const digest = `@sha256:${"a".repeat(64)}`;
  const container = (image) => `container:\n      image: ${image}`;
  const service = (image) => `services:\n      db:\n        image: ${image}`;

  const bad = [
    ["a tag only", "node:20"],
    ["no tag at all", "node"],
    ["a 63-hex digest", `node@sha256:${"a".repeat(63)}`],
    ["a 65-hex digest", `node@sha256:${"a".repeat(65)}`],
    ["an uppercase digest", `node@sha256:${"A".repeat(64)}`],
    ["a digest followed by text", `node${digest} extra`],
    ["a digest in the middle", `node${digest}:20`],
    ["a space in the name", `no de${digest}`],
    ["an expression", "${{ matrix.image }}"],
    ["an empty image name", digest],
  ];
  for (const [name, image] of bad) {
    it(`flags a container image with ${name}`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ jobExtra: container(JSON.stringify(image)) }));
      assert.deepEqual(violations.map((v) => v.rule), ["unpinned-container-image"]);
      assertViolation(violations, "unpinned-container-image", '"build"');
    });

    it(`flags a service image with ${name}`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ jobExtra: service(JSON.stringify(image)) }));
      assert.deepEqual(violations.map((v) => v.rule), ["unpinned-container-image"]);
      assertViolation(violations, "unpinned-container-image", '"db"');
    });
  }

  it("flags a container given as a string", () => {
    const violations = checkWorkflow("fixture.yml", workflow({ jobExtra: "container: node:20" }));
    assert.deepEqual(violations.map((v) => v.rule), ["unpinned-container-image"]);
  });

  it("flags a container mapping without an image", () => {
    const violations = checkWorkflow("fixture.yml", workflow({ jobExtra: "container:\n      options: --user 1000" }));
    assert.deepEqual(violations.map((v) => v.rule), ["unpinned-container-image"]);
  });

  it("flags a service without an image", () => {
    const violations = checkWorkflow("fixture.yml", workflow({ jobExtra: "services:\n      db:\n        env:\n          X: y" }));
    assert.deepEqual(violations.map((v) => v.rule), ["unpinned-container-image"]);
  });

  it("reports every unpinned service", () => {
    const text = workflow({ jobExtra: "services:\n      a:\n        image: x:1\n      b:\n        image: y:2" });
    assert.deepEqual(rulesOf(text), ["unpinned-container-image", "unpinned-container-image"]);
  });

  const good = [
    ["a name with a digest", `node${digest}`],
    ["a registry path with a digest", `ghcr.io/owner/image${digest}`],
    ["a tag plus a digest", `node:20${digest}`],
    ["a digest using every hex character", `node@sha256:${"0123456789abcdef".repeat(4)}`],
  ];
  for (const [name, image] of good) {
    it(`accepts a container and a service pinned as ${name}`, () => {
      assert.deepEqual(rulesOf(workflow({ jobExtra: container(image) })), []);
      assert.deepEqual(rulesOf(workflow({ jobExtra: service(image) })), []);
      assert.deepEqual(rulesOf(workflow({ jobExtra: `container: ${image}` })), []);
    });
  }

  it("allows a job with neither container nor services", () => {
    assert.deepEqual(rulesOf(workflow()), []);
  });
});

describe("privileged triggers: derived refs and run bodies", () => {
  // This block tests the checkout rules alone, so the fixture is approved for the privileged trigger.
  const PRT = "on:\n  pull_request_target:";
  const WR = "on:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]";
  const checkoutWith = (key, value) => `with:\n          persist-credentials: false\n          ${key}: "${value}"`;

  const derived = ["env.REF", "steps.x.outputs.ref", "needs.a.outputs.ref", "ENV.REF", "env['REF']", "format('{0}', env.REF)"];
  for (const on of [PRT, WR]) {
    for (const expression of derived) {
      for (const key of ["ref", "repository"]) {
        it(`flags ${key}: \${{ ${expression} }} (cannot be proven not to be PR-controlled)`, () => {
          const violations = checkApproved(workflow({ on, checkoutWith: checkoutWith(key, `\${{ ${expression} }}`) }));
          assert.deepEqual(violations.map((v) => v.rule), ["privileged-trigger-checkout"]);
          assertViolation(violations, "privileged-trigger-checkout", expression);
          assertViolation(violations, "privileged-trigger-checkout", `takes the ${key} `);
          assertViolation(violations, "privileged-trigger-checkout", "in a workflow with a privileged trigger");
        });
      }
    }
  }

  it("does not treat a literal branch name that merely starts with env as derived", () => {
    assert.deepEqual(approvedRulesOf(workflow({ on: PRT, checkoutWith: "with:\n          persist-credentials: false\n          ref: env-main" })), []);
  });

  const notDerived = ["matrix.env.x", "matrix.steps.x", "matrix.needs.x", "environment", "stepsx", "needsx"];
  for (const expression of notDerived) {
    it(`does not treat \${{ ${expression} }} as derived from env/steps/needs`, () => {
      assert.deepEqual(approvedRulesOf(workflow({ on: PRT, checkoutWith: checkoutWith("ref", `\${{ ${expression} }}`) })), []);
    });
  }

  it("does not flag matrix-derived refs", () => {
    assert.deepEqual(approvedRulesOf(workflow({ on: PRT, checkoutWith: checkoutWith("ref", "${{ matrix.ref }}") })), []);
  });

  it("allows derived refs in a pull_request workflow", () => {
    assert.deepEqual(approvedRulesOf(workflow({ on: "on:\n  pull_request:", checkoutWith: checkoutWith("ref", "${{ env.REF }}") })), []);
  });

  const forbiddenRuns = [
    ["gh pr checkout", "gh pr checkout 123"],
    ["gh pr co", "gh pr co 123"],
    ["gh pr checkout after other commands", "echo start\ngh pr checkout \"$PR\""],
    ["git fetch of refs/pull", "git fetch origin refs/pull/123/head"],
    ["git fetch of the pull/N/head shorthand", "git fetch origin pull/123/head:pr"],
    ["git fetch of a merge ref", "git fetch origin refs/pull/123/merge"],
    ["git checkout of refs/pull", "git checkout refs/pull/123/head"],
    ["git switch to refs/pull", "git switch --detach refs/pull/123/head"],
    ["git pull of refs/pull", "git pull origin refs/pull/123/head"],
    ["git merge of refs/pull", "git merge refs/pull/123/head"],
    ["git fetch split across continuation lines", "git fetch origin \\\n  refs/pull/123/head"],
    ["git checkout of the PR head sha", "git checkout ${{ github.event.pull_request.head.sha }}"],
    ["a bare gh pr checkout", "gh pr checkout"],
    ["gh pr checkout with extra spaces", "gh  pr  checkout  1"],
    ["git fetch with extra spaces", "git  fetch  origin  refs/pull/123/head"],
    ["git fetch of the pull/N/merge shorthand", "git fetch origin pull/1/merge:pr"],
    ["git checkout separated by tabs", "git\tcheckout\trefs/pull/1/head"],
  ];
  for (const on of [PRT, WR]) {
    for (const [name, script] of forbiddenRuns) {
      it(`flags ${name} in a ${on.includes("workflow_run") ? "workflow_run" : "pull_request_target"} run body`, () => {
        const violations = checkApproved(workflow({ on, steps: runScript(script, { name: "fetch" }) }));
        const hit = violations.find((v) => v.rule === "privileged-trigger-checkout");
        assert.ok(hit, JSON.stringify(violations));
        assert.ok(hit.message.includes('"fetch"'), hit.message);
        assert.ok(hit.message.includes("in a workflow with a privileged trigger"), hit.message);
      });
    }
  }

  const wrappers = [
    ["a semicolon", "cd /x; CMD"],
    ["&&", "a && CMD"],
    ["a single &", "a & CMD"],
    ["a pipe", "a | CMD"],
    ["a subshell", "(CMD)"],
    ["backticks", "x=`CMD`"],
    ["a command substitution", "x=$(CMD)"],
    ["an env prefix with a long name", "FOO_BAR=1 CMD"],
    ["an empty env value", "FOO= CMD"],
    ["two spaces after an env prefix", "A=1  CMD"],
    ["two env prefixes", "A=1 B=2 CMD"],
  ];
  for (const [command, cmd] of [["gh pr checkout", "gh pr checkout 1"], ["git fetch of a PR ref", "git fetch origin refs/pull/1/head"]]) {
    for (const [name, template] of wrappers) {
      it(`flags ${command} after ${name}`, () => {
        const violations = checkApproved(workflow({ on: PRT, steps: runScript(template.replace("CMD", cmd), { name: "fetch" }) }));
        assert.ok(violations.some((v) => v.rule === "privileged-trigger-checkout"), JSON.stringify(violations));
      });
    }
  }

  const allowedRuns = [
    ["git fetch of main", "git fetch origin main"],
    ["git checkout of a branch", "git checkout main"],
    ["echo mentioning refs/pull", "echo refs/pull/123/head"],
    ["gh pr view", "gh pr view 123"],
    ["a comment-like pr checkout word elsewhere", "echo gh pr checkout"],
    ["echo of a git fetch of a PR ref", "echo git fetch origin refs/pull/1/head"],
    ["a name ending in pull", "git fetch origin mypull/1/head:x"],
    ["a nested path after pull/", "git fetch origin pull/a/b/head"],
    ["an empty segment after pull/", "git fetch origin pull//head"],
    ["pull/N/heads", "git fetch origin pull/1/heads"],
    ["a word=value token that is not an assignment (gh)", "=1 gh pr checkout 1"],
    ["a word=value token that is not an assignment (git)", "=1 git fetch origin refs/pull/1/head"],
    ["an assignment glued to gh", "FOO=1gh pr checkout 1"],
    ["an assignment glued to git", "FOO=1git fetch origin refs/pull/1/head"],
    ["ghpr", "ghpr checkout 1"],
    ["gh prcheckout", "gh prcheckout 1"],
    ["gh pr checkoutx", "gh pr checkoutx 1"],
    ["gitfetch", "gitfetch origin refs/pull/1/head"],
    ["git fetchx", "git fetchx origin refs/pull/1/head"],
  ];
  for (const [name, script] of allowedRuns) {
    it(`allows ${name} in a pull_request_target run body`, () => {
      assert.deepEqual(approvedRulesOf(workflow({ on: PRT, steps: runScript(script) })), []);
    });
  }

  it("allows gh pr checkout and PR-ref fetches in a pull_request workflow (the rule is for privileged triggers)", () => {
    const text = workflow({ on: "on:\n  pull_request:", steps: runScript("gh pr checkout 1\ngit fetch origin refs/pull/1/head") });
    assert.deepEqual(approvedRulesOf(text), []);
  });
});

describe("composite actions", () => {
  const checkout = `- uses: actions/checkout@${SHA} # v1.2.3\n        with:\n          persist-credentials: false`;
  const run = (script, options) => runScript(script, options);

  it("a compliant composite action has no violations", () => {
    assert.deepEqual(checkAction("actions/x/action.yml", compositeAction(joinSteps(checkout, run("echo hi")))), []);
  });

  const bad = [
    ["an unpinned action", joinSteps(checkout.replace(SHA, "main")), "unpinned-action"],
    ["a SHA pin without a version comment", joinSteps(checkout.replace(" # v1.2.3", "")), "missing-version-comment"],
    ["a run step without shell", joinSteps(run("echo hi", { shell: null })), "missing-shell"],
    ["event interpolation", joinSteps(run('echo "${{ github.event.issue.title }}"')), "event-interpolation-in-run"],
    ["inputs interpolation (use env:)", joinSteps(run('echo "${{ inputs.name }}"')), "event-interpolation-in-run"],
    ["a checkout that persists credentials", joinSteps("- uses: actions/checkout@" + SHA + " # v1.2.3"), "checkout-persist-credentials"],
    ["an insecure curl", joinSteps(run("curl -fsSL https://example.invalid/x")), "curl-insecure"],
  ];
  for (const [name, steps, rule] of bad) {
    it(`flags ${name}`, () => {
      const violations = checkAction("actions/x/action.yml", compositeAction(steps));
      assert.ok(violations.some((v) => v.rule === rule), JSON.stringify(violations));
      assert.equal(violations[0].file, "actions/x/action.yml");
    });
  }

  it("labels findings as composite-action steps", () => {
    const violations = checkAction("actions/x/action.yml", compositeAction(joinSteps(run("echo hi", { name: "named", shell: null }))));
    assertViolation(violations, "missing-shell", 'composite action step "named"');
  });

  for (const using of ["Composite", "COMPOSITE", "cOmPoSiTe"]) {
    it(`gives a bad step in a "using: ${using}" action the full step rules`, () => {
      const text = compositeAction(joinSteps(run("echo hi", { shell: null }))).replace("using: composite", `using: ${using}`);
      assert.notEqual(text, compositeAction(joinSteps(run("echo hi", { shell: null }))), "the replacement must change the action");
      const violations = checkAction("actions/x/action.yml", text);
      assert.deepEqual(violations.map((v) => v.rule), ["missing-shell"]);
      assert.equal(violations[0].file, "actions/x/action.yml");
    });

    it(`accepts a good "using: ${using}" action`, () => {
      assert.deepEqual(checkAction("actions/x/action.yml", compositeAction(joinSteps(run("echo hi"))).replace("using: composite", `using: ${using}`)), []);
    });
  }

  it("does not demand permissions or runs-on (an action has neither)", () => {
    assert.deepEqual(checkAction("actions/x/action.yml", compositeAction(joinSteps(run("echo hi")))), []);
  });

  for (const using of ["node20", "node16", "NODE20", "docker", "Docker", "composite-x", "compositee"]) {
    it(`rejects a "using: ${using}" action as non-composite-local-action (its code is not scanned), even with a steps key`, () => {
      const text = `name: x\ndescription: d\nruns:\n  using: ${using}\n  main: index.js\n  steps:\n    - run: echo hi\n`;
      const violations = checkAction("actions/x/action.yml", text);
      assert.deepEqual(violations.map((v) => v.rule), ["non-composite-local-action"]);
      assert.equal(violations[0].file, "actions/x/action.yml");
      assert.ok(violations[0].message.includes("actions/x/action.yml") && violations[0].message.includes(`"${using}"`), violations[0].message);
      assert.ok(violations[0].message.includes("only composite actions may live in the scanned roots"), violations[0].message);
      assert.ok(violations[0].message.includes("node and docker action code is not scanned"), violations[0].message);
      assert.ok(violations[0].message.includes("the repository root's action file, actions/ and .github/"), violations[0].message);
    });
  }

  for (const [name, using, found] of [
    ["missing", "", "null"],
    ["null", "using:\n", "null"],
    ["a number", "using: 5\n", "5"],
    ["a boolean", "using: true\n", "true"],
    ["a list", "using: [composite]\n", '["composite"]'],
    ["a mapping", "using: {a: b}\n", '{"a":"b"}'],
  ]) {
    it(`throws, naming the file and the value found, when runs.using is ${name}`, () => {
      const text = `name: x\ndescription: d\nruns:\n  ${using.replace(/\n$/, "")}\n  steps: []\n`;
      assert.throws(
        () => checkAction("actions/x/action.yml", text),
        (error) => error.message === `actions/x/action.yml: action runs.using must be a string (found: ${found})`,
      );
    });
  }

  it("fails loudly on a document without a runs mapping", () => {
    assert.throws(() => checkAction("actions/x/action.yml", "name: x\n"), /actions\/x\/action\.yml: action has no runs mapping/);
  });

  it("fails loudly on invalid YAML", () => {
    assert.throws(() => checkAction("actions/x/action.yml", "runs: [unclosed"), /actions\/x\/action\.yml: invalid YAML/);
  });
});

// The `gh secret set --body -` trap (the 2026-12-16 production incident: the
// stdin form stored the literal one-character dash as GH_APP_ID when its stdin
// pipe failed): the kit refuses the form wherever a kit-scanned workflow or
// composite action runs commands, in run scripts and `with.script` inputs
// alike. The working form is the direct argument, `--body "value"`.
describe("secret-set-stdin-body", () => {
  const bad = [
    ["a bare dash body", "gh secret set GH_APP_ID --body -"],
    ["a quoted dash body", 'gh secret set GH_APP_ID --body "-"'],
    ["an equals-attached dash body", "gh secret set GH_APP_ID --body=-"],
    ["a short-flag dash body", "gh secret set GH_APP_ID -b -"],
    ["a short-flag attached dash body", "gh secret set GH_APP_ID -b-"],
    ["a short-flag equals dash body", "gh secret set GH_APP_ID -b=-"],
    ["a dash body after other flags", "gh secret set GH_APP_ID --visibility all --body -"],
    ["an environment prefix", "VALUE=x gh secret set GH_APP_ID --body -"],
    ["a command after a semicolon", "cd /tmp; gh secret set GH_APP_ID --body -"],
    ["a command after &&", "cd /tmp && gh secret set GH_APP_ID --body -"],
    ["a pipeline tail", "echo x | gh secret set GH_APP_ID --body -"],
    ["a subshell", "(gh secret set GH_APP_ID --body -)"],
    ["an absolute gh path", "/usr/bin/gh secret set GH_APP_ID --body -"],
    ["a backtick substitution", "x=`gh secret set GH_APP_ID --body -`"],
    ["a command substitution", "x=$(gh secret set GH_APP_ID --body -)"],
    ["a continuation line", "gh secret set GH_APP_ID \\\n  --body -"],
    ["a dash body on a later line of the script", "echo start\ngh secret set GH_APP_ID --body -"],
    ["an equals form inside a github-script input", "gh api repos/o/r -f x=1\ngh secret set GH_APP_ID --body=-"],
  ];
  for (const [name, script] of bad) {
    it(`flags ${name}`, () => {
      const violations = checkWorkflow("fixture.yml", workflow({ steps: runScript(script, { name: "store-secret" }) }));
      assert.deepEqual(violations.map((v) => v.rule), ["secret-set-stdin-body"]);
      assertViolation(violations, "secret-set-stdin-body", '"store-secret"');
    });
  }

  it("flags the form inside a with.script input (the github-script surface)", () => {
    const violations = checkWorkflow("fixture.yml", workflow({ steps: withScript(`actions/github-script@${SHA}`, "gh secret set GH_APP_ID --body -") }));
    assert.deepEqual(violations.map((v) => v.rule), ["secret-set-stdin-body"]);
    assertViolation(violations, "secret-set-stdin-body", "script input");
  });

  it("reports one violation per offending line", () => {
    const script = "gh secret set A --body -\ngh secret set B --body -";
    const violations = checkWorkflow("fixture.yml", workflow({ steps: runScript(script, { name: "store-secrets" }) }));
    assert.equal(violations.length, 2);
    assert.deepEqual(violations.map((v) => v.rule), ["secret-set-stdin-body", "secret-set-stdin-body"]);
    assert.ok(violations[0].message.includes("gh secret set A"));
    assert.ok(violations[1].message.includes("gh secret set B"));
  });

  it("names the working form in the remediation", () => {
    const [violation] = checkWorkflow("fixture.yml", workflow({ steps: runScript("gh secret set GH_APP_ID --body -", { name: "store-secret" }) }));
    assert.ok(violation.message.includes('--body "value"'), `message must name the direct-argument form: ${violation.message}`);
    assert.ok(violation.message.includes("secret-set-stdin-body") === false, "the rule name stays in the rule field, not the message");
  });

  const good = [
    ["the direct-argument working form", 'gh secret set GH_APP_ID --body "16543210"'],
    ["an env-var value", 'gh secret set GH_APP_ID --body "$SECRET_VALUE"'],
    ["an unquoted value", "gh secret set GH_APP_ID --body plain-value"],
    ["the short flag with a value", 'gh secret set GH_APP_ID -b "16543210"'],
    ["the short flag equals form", "gh secret set GH_APP_ID -b=16543210"],
    ["a file redirect (intentional stdin)", "gh secret set GH_APP_ID < secret-file"],
    ["no body flag (the prompt path)", "gh secret set GH_APP_ID"],
    ["another gh secret subcommand", "gh secret list --repo o/r"],
    ["a dash body on another subcommand", "gh release create v1 --notes -"],
    ["gh secret set as quoted text, not a command", "echo gh secret set is guarded"],
    ["an unrelated dash", "echo --body -"],
    ["a different tool with the same flag", "other-tool secret set GH_APP_ID --body -"],
  ];
  for (const [name, script] of good) {
    it(`does not flag ${name}`, () => {
      assert.deepEqual(checkWorkflow("fixture.yml", workflow({ steps: runScript(script, { name: "store-secret" }) })), []);
    });
  }
});
