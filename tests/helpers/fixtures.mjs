// Shared fixtures for the policy tests: a known-good workflow builder, the
// independently hard-coded expected policy lists, and scratch-repository
// helpers. Not a test file (it does not match tests/*.test.mjs).
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SHA = "0123456789abcdef0123456789abcdef01234567";

// Hard-coded on purpose: the policy exports are asserted against these
// literals, so dropping an entry from the policy is caught by a test.
export const EXPECTED_REQUIRED_WORKFLOWS = ["actionlint.yml", "ci.yml", "codeql.yml", "security.yml"];

// The status-check names the branch ruleset requires, by the workflow file that
// must emit them (a job emits its `name:`, else its job id; a matrix name is
// expanded over the matrix values).
export const EXPECTED_REQUIRED_WORKFLOW_CHECKS = {
  "ci.yml": ["pr-title", "lint", "test", "license-check", "workflow-policy", "version-immutability"],
  "actionlint.yml": ["actionlint"],
  "security.yml": ["gitleaks secret scan"],
  "codeql.yml": ["analyze (javascript-typescript)", "analyze (actions)"],
};

// Directories CODEOWNERS must own with an explicit line, and the files the
// policy gate pins by exact path: the gate's two scripts and the gitleaks
// baseline (its growth is an owner-approved change).
export const EXPECTED_CODEOWNERS_CRITICAL_PATHS = [".github", "actions", "infra"];
export const EXPECTED_CODEOWNERS_CRITICAL_FILES = [".gitleaks-baseline.json", "scripts/check-workflows.mjs", "scripts/workflow-policy.mjs"];

// The concrete paths whose effective CODEOWNERS owner the policy simulates (it
// evaluates every rule, last match wins, for each of them): the gate scripts,
// the gitleaks baseline, CODEOWNERS itself, every required workflow file, the
// package files, and one representative probe path under each critical
// directory. The probe segment is the name the probe paths use.
export const EXPECTED_CODEOWNERS_PROBE = "probe";
export const EXPECTED_CODEOWNERS_SIMULATED_PATHS = [
  ".github/CODEOWNERS",
  ".github/probe",
  ".github/workflows/actionlint.yml",
  ".github/workflows/ci.yml",
  ".github/workflows/codeql.yml",
  ".github/workflows/security.yml",
  ".gitleaks-baseline.json",
  "actions/probe/action.yml",
  "infra/probe",
  "package-lock.json",
  "package.json",
  "scripts/check-workflows.mjs",
  "scripts/workflow-policy.mjs",
];

export const EXPECTED_GOVERNANCE_FILES = [
  ".editorconfig",
  ".github/CODEOWNERS",
  ".github/ISSUE_TEMPLATE/bug_report.md",
  ".github/ISSUE_TEMPLATE/config.yml",
  ".github/ISSUE_TEMPLATE/feature_request.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/dependabot.yml",
  ".gitignore",
  ".gitleaks-baseline.json",
  ".gitleaks.toml",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "LICENSE",
  "NOTICE",
  "README.md",
  "SECURITY.md",
  "githooks/pre-commit",
  "githooks/pre-push",
  "scripts/security/README.md",
  "scripts/security/install-hooks.sh",
  "scripts/security/scan-history.sh",
  "scripts/security/scan-push-range.sh",
];

// The triggers that run in the base repository's context (for most the default
// branch, for pull_request_target the PR base branch) with its secrets and a
// write-capable token (P) AND can be caused by, or carry free text from, an
// outside actor who is not a repository collaborator (Q).
// pull_request_review and pull_request_review_comment (same-repository runs get
// secrets but run on the PR merge ref, so P is not met as defined) and
// repository_dispatch (P holds; Q fails because sending needs write access, but
// client_payload is free text) are denied defensively. Also the workflow file
// base names the owner approved for them (none today; growing it is a reviewed,
// owner-approved change, like the gitleaks baseline).
export const EXPECTED_PRIVILEGED_TRIGGERS = [
  "pull_request_target",
  "workflow_run",
  "issue_comment",
  "issues",
  "discussion",
  "discussion_comment",
  "pull_request_review",
  "pull_request_review_comment",
  "repository_dispatch",
  "gollum",
  "fork",
  "watch",
];
export const EXPECTED_PRIVILEGED_TRIGGER_ALLOWLIST = [];

// The directories (relative to the repository root) searched, recursively, for
// composite action files named action.yml or action.yaml in any case.
export const EXPECTED_ACTION_SEARCH_ROOTS = ["actions", ".github"];

// The file names (matched in any case) of a composite action: found under the
// action search roots at any depth, and directly in the repository root.
export const EXPECTED_ACTION_FILE_NAMES = ["action.yml", "action.yaml"];

// The string the policy forbids in any file, assembled at runtime so this
// repository never contains it literally.
export const INLINE_ALLOW_MARKER = ["gitleaks", "allow"].join(":");

const created = [];

export function cleanupScratch() {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
}

export function makeTempDir(label) {
  const dir = mkdtempSync(path.join(tmpdir(), `${label}-`));
  created.push(dir);
  return dir;
}

export function writeRepoFile(root, relPath, content) {
  mkdirSync(path.dirname(path.join(root, relPath)), { recursive: true });
  writeFileSync(path.join(root, relPath), content);
}

// A symbolic link at <root>/<relPath> pointing at `target` (taken relative to the
// link's directory, as symlinkSync does); its parent directories are created.
export function symlinkAt(root, target, relPath) {
  mkdirSync(path.dirname(path.join(root, relPath)), { recursive: true });
  symlinkSync(target, path.join(root, relPath));
}

// A scratch repository holding exactly what checkRepository reads: the real
// workflows and the real governance files (copied from the literal list).
export function scratchRepo() {
  const dir = makeTempDir("policy-repo");
  cpSync(path.join(REPO_ROOT, ".github", "workflows"), path.join(dir, ".github", "workflows"), { recursive: true });
  for (const file of EXPECTED_GOVERNANCE_FILES) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    cpSync(path.join(REPO_ROOT, file), path.join(dir, file));
  }
  return dir;
}

export const indent = (text, spaces) =>
  text
    .split("\n")
    .map((line) => `${" ".repeat(spaces)}${line}`)
    .join("\n");

// A run step (block scalar). `shell: null` omits the shell key.
export function runScript(script, { name = "step", shell = "bash" } = {}) {
  const shellLine = shell === null ? "" : `\n        shell: ${shell}`;
  return `- name: ${name}${shellLine}\n        run: |\n${indent(script, 10)}`;
}

// An action step carrying `with.script`; `uses` is the pinned reference.
export function withScript(uses, script, comment = "v1.0.0") {
  return `- uses: "${uses}" # ${comment}\n        with:\n          script: |\n${indent(script, 12)}`;
}

export const joinSteps = (...steps) => steps.join("\n      ");

// A workflow that satisfies every rule; negative fixtures change one aspect.
export function workflow({
  on = "on:\n  pull_request:",
  top = "permissions: {}",
  jobPermissions = "permissions:\n      contents: read",
  runsOn = "ubuntu-latest",
  jobExtra = "",
  checkoutUses = `actions/checkout@${SHA} # v1.2.3`,
  checkoutWith = "with:\n          persist-credentials: false",
  checkout = null,
  runStep = "- name: say\n        shell: bash\n        run: echo hello",
  steps = "",
} = {}) {
  const checkoutStep = checkout ?? `- uses: ${checkoutUses}${checkoutWith ? `\n        ${checkoutWith}` : ""}`;
  return `name: fixture
${on}
${top}
jobs:
  build:
    runs-on: ${runsOn}
    ${jobPermissions}
    ${jobExtra}
    steps:
      ${checkoutStep}
      ${runStep}
      ${steps}
`;
}

// A composite action carrying the given step blocks.
export function compositeAction(steps) {
  return `name: fixture action
description: fixture
runs:
  using: composite
  steps:
      ${steps}
`;
}

// A composite action that breaks one step rule (a run step without shell), and
// the same action made compliant.
export const badAction = compositeAction(joinSteps(runScript("echo hi", { shell: null })));
export const goodAction = compositeAction(joinSteps(runScript("echo hi")));

// "<file>:<rule>" for each violation, in order.
export const located = (violations) => violations.map((v) => `${v.file}:${v.rule}`);
