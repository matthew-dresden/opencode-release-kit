// Workflow and governance policy checks, as pure functions over file text.
//
// Used by tests/workflow-policy.test.mjs (positive: the real repository;
// negative: deliberately bad fixtures) and by scripts/check-workflows.mjs
// (the `npm run check:workflows` gate and the CI `workflow-policy` job).
//
// Every checker returns an array of violations
//   { file, rule, message }
// and throws (fail fast) when its input cannot be interpreted at all, so an
// unparseable workflow can never read as "no violations".
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { parse } from "yaml";

// The workflow files the repository must always ship.
export const REQUIRED_WORKFLOWS = ["ci.yml", "actionlint.yml", "security.yml", "codeql.yml"];

// Governance and tooling files that must exist and be non-empty.
export const GOVERNANCE_FILES = [
  "README.md",
  "LICENSE",
  "NOTICE",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "CHANGELOG.md",
  ".editorconfig",
  ".gitignore",
  ".gitleaks.toml",
  ".gitleaks-baseline.json",
  ".github/CODEOWNERS",
  ".github/dependabot.yml",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/ISSUE_TEMPLATE/bug_report.md",
  ".github/ISSUE_TEMPLATE/feature_request.md",
  ".github/ISSUE_TEMPLATE/config.yml",
  "githooks/pre-commit",
  "githooks/pre-push",
  "scripts/security/install-hooks.sh",
  "scripts/security/scan-history.sh",
  "scripts/security/README.md",
];

// Dependabot ecosystems that must be covered for the root directory.
export const REQUIRED_DEPENDABOT_ECOSYSTEMS = ["github-actions", "npm"];

// Paths CODEOWNERS must name explicitly (beyond the `*` default).
export const CODEOWNERS_CRITICAL_PATHS = [".github", "infra", "actions"];

const FULL_SHA = /^[^@\s]+@[0-9a-f]{40}$/;
const DOCKER_DIGEST = /^docker:\/\/\S+@sha256:[0-9a-f]{64}$/;
const USES_LINE = /^\s*(?:-\s+)?uses:\s*(['"]?)([^\s'"#]+)\1\s*(#.*)?$/;
const VERSION_COMMENT = /#\s*v?\d/;
const EXPRESSION = /\$\{\{([\s\S]*?)\}\}/g;
const UNTRUSTED_CONTEXT = /\bgithub\.event\.|\bgithub\.head_ref\b|\bgithub\s*\[\s*['"](?:event|head_ref)['"]\s*\]/;
const PR_HEAD_REF = /github\.event\.pull_request\.(?:head|merge)|github\.head_ref|refs\/pull\/|github\.event\.workflow_run\.head/;
const PR_HEAD_REPOSITORY = /\.head\.repo|head_repository/;
const PATH_FILTER_KEYS = ["paths", "paths-ignore"];

function violation(file, rule, message) {
  return { file, rule, message };
}

function parseYaml(file, text) {
  try {
    return parse(text);
  } catch (error) {
    throw new Error(`${file}: invalid YAML: ${error.message}`);
  }
}

function isMapping(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function triggerNames(on) {
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on;
  if (isMapping(on)) return Object.keys(on);
  return [];
}

function stepLabel(jobId, step, index) {
  return `job "${jobId}" step ${step.name ? `"${step.name}"` : `#${index + 1}`}`;
}

function checkUsesPins(file, text, doc) {
  const violations = [];
  const uses = [];
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    if (typeof job.uses === "string") uses.push({ where: `job "${jobId}"`, value: job.uses });
    (job.steps ?? []).forEach((step, index) => {
      if (typeof step.uses === "string") uses.push({ where: stepLabel(jobId, step, index), value: step.uses });
    });
  }
  for (const { where, value } of uses) {
    if (value.startsWith("./")) continue;
    const pinned = value.startsWith("docker://") ? DOCKER_DIGEST.test(value) : FULL_SHA.test(value);
    if (!pinned) {
      violations.push(violation(file, "unpinned-action", `${where} uses "${value}": pin it to a full 40-hex commit SHA (docker images to an @sha256 digest)`));
    }
  }
  // A SHA pin without its version comment is unreviewable: text-level check.
  for (const line of text.split("\n")) {
    const match = USES_LINE.exec(line);
    if (!match) continue;
    const value = match[2];
    if (FULL_SHA.test(value) && !VERSION_COMMENT.test(match[3] ?? "")) {
      violations.push(violation(file, "missing-version-comment", `"${value}" is SHA-pinned without a trailing "# vX.Y.Z" version comment`));
    }
  }
  return violations;
}

function checkShell(file, doc) {
  const violations = [];
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    (job.steps ?? []).forEach((step, index) => {
      if (step.run !== undefined && step.shell !== "bash") {
        violations.push(violation(file, "missing-shell", `${stepLabel(jobId, step, index)} has a run script without "shell: bash" (found: ${JSON.stringify(step.shell ?? null)})`));
      }
    });
  }
  return violations;
}

function writeScopes(permissions) {
  if (permissions === "write-all") return ["write-all"];
  if (isMapping(permissions)) {
    return Object.entries(permissions)
      .filter(([, level]) => level === "write")
      .map(([scope]) => scope);
  }
  return [];
}

function checkPermissions(file, doc) {
  const violations = [];
  const topLevel = doc.permissions;
  for (const scope of writeScopes(topLevel)) {
    violations.push(violation(file, "top-level-write-permission", `workflow-level permissions grant "${scope}: write"; declare "permissions: {}" (or read scopes) at the top and grant writes per job`));
  }
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    if (topLevel === undefined && job.permissions === undefined) {
      violations.push(violation(file, "missing-permissions", `job "${jobId}" has no permissions and the workflow declares none at the top level`));
    }
    if (job.permissions === "write-all") {
      violations.push(violation(file, "write-all-permission", `job "${jobId}" declares "permissions: write-all"; grant only the scopes it needs`));
    }
  }
  return violations;
}

function untrustedExpressions(script) {
  return [...script.matchAll(EXPRESSION)].map((match) => match[1].trim()).filter((expr) => UNTRUSTED_CONTEXT.test(expr));
}

function checkEventInterpolation(file, doc) {
  const violations = [];
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    (job.steps ?? []).forEach((step, index) => {
      const scripts = [];
      if (typeof step.run === "string") scripts.push(["run script", step.run]);
      if (typeof step.uses === "string" && step.uses.startsWith("actions/github-script@") && typeof step.with?.script === "string") {
        scripts.push(["github-script body", step.with.script]);
      }
      for (const [kind, script] of scripts) {
        for (const expr of untrustedExpressions(script)) {
          violations.push(violation(file, "event-interpolation-in-run", `${stepLabel(jobId, step, index)} interpolates "\${{ ${expr} }}" into a ${kind}; pass it through env: instead`));
        }
      }
    });
  }
  return violations;
}

function checkPullRequestTarget(file, doc) {
  if (!triggerNames(doc.on).includes("pull_request_target")) return [];
  const violations = [];
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    (job.steps ?? []).forEach((step, index) => {
      if (typeof step.uses !== "string" || !step.uses.startsWith("actions/checkout@")) return;
      const ref = String(step.with?.ref ?? "");
      const repository = String(step.with?.repository ?? "");
      if (PR_HEAD_REF.test(ref)) {
        violations.push(violation(file, "pull-request-target-checkout", `${stepLabel(jobId, step, index)} checks out the PR head ref "${ref}" in a pull_request_target workflow`));
      }
      if (PR_HEAD_REPOSITORY.test(repository)) {
        violations.push(violation(file, "pull-request-target-checkout", `${stepLabel(jobId, step, index)} checks out the PR head repository "${repository}" in a pull_request_target workflow`));
      }
    });
  }
  return violations;
}

function checkActionlintTriggers(file, doc) {
  if (path.basename(file) !== "actionlint.yml" || !isMapping(doc.on)) return [];
  const violations = [];
  for (const [trigger, config] of Object.entries(doc.on)) {
    if (!isMapping(config)) continue;
    for (const key of PATH_FILTER_KEYS) {
      if (key in config) {
        violations.push(violation(file, "actionlint-paths-filter", `trigger "${trigger}" has a "${key}" filter; actionlint must report on every PR and push so the required check never goes missing`));
      }
    }
  }
  return violations;
}

// All workflow rules over one workflow file's text.
export function checkWorkflow(file, text) {
  const doc = parseYaml(file, text);
  if (!isMapping(doc) || !isMapping(doc.jobs)) {
    throw new Error(`${file}: workflow has no jobs mapping`);
  }
  return [
    ...checkUsesPins(file, text, doc),
    ...checkShell(file, doc),
    ...checkPermissions(file, doc),
    ...checkEventInterpolation(file, doc),
    ...checkPullRequestTarget(file, doc),
    ...checkActionlintTriggers(file, doc),
  ];
}

// dependabot.yml must cover every required ecosystem for the root directory.
export function checkDependabot(text, file = ".github/dependabot.yml") {
  const doc = parseYaml(file, text);
  const updates = isMapping(doc) && Array.isArray(doc.updates) ? doc.updates : [];
  const covers = (entry, ecosystem) =>
    entry["package-ecosystem"] === ecosystem && (entry.directory === "/" || (Array.isArray(entry.directories) && entry.directories.includes("/")));
  return REQUIRED_DEPENDABOT_ECOSYSTEMS.filter((ecosystem) => !updates.some((entry) => isMapping(entry) && covers(entry, ecosystem))).map((ecosystem) =>
    violation(file, "dependabot-ecosystem", `dependabot must cover the "${ecosystem}" ecosystem for directory "/"`),
  );
}

function normalizeOwnedPath(pattern) {
  return pattern.replace(/^\//, "").replace(/(?:\/\*\*|\/\*|\/)$/, "");
}

// CODEOWNERS must own `*` and name the critical paths explicitly.
export function checkCodeowners(text, file = ".github/CODEOWNERS") {
  const rules = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.split(/\s+/));
  const violations = [];
  if (!rules.some(([pattern, ...owners]) => pattern === "*" && owners.length > 0)) {
    violations.push(violation(file, "codeowners-default", 'CODEOWNERS must contain a "*" rule with at least one owner'));
  }
  for (const critical of CODEOWNERS_CRITICAL_PATHS) {
    if (!rules.some(([pattern, ...owners]) => normalizeOwnedPath(pattern) === critical && owners.length > 0)) {
      violations.push(violation(file, "codeowners-critical-path", `CODEOWNERS must own "${critical}" with an explicit line`));
    }
  }
  return violations;
}

// Workflow file names under <root>/.github/workflows, sorted.
export function listWorkflowFiles(root) {
  const dir = path.join(root, ".github", "workflows");
  if (!existsSync(dir)) throw new Error(`${dir}: workflows directory is missing`);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();
}

function readIfPresent(root, relPath) {
  const full = path.join(root, relPath);
  return existsSync(full) ? readFileSync(full, "utf8") : null;
}

// Every check over the repository checked out at <root>.
export function checkRepository(root) {
  const violations = [];
  const workflows = listWorkflowFiles(root);

  for (const required of REQUIRED_WORKFLOWS) {
    if (!workflows.includes(required)) {
      violations.push(violation(`.github/workflows/${required}`, "required-workflow", `required workflow ${required} is missing`));
    }
  }
  for (const name of workflows) {
    violations.push(...checkWorkflow(name, readFileSync(path.join(root, ".github", "workflows", name), "utf8")));
  }

  const present = new Set();
  for (const file of GOVERNANCE_FILES) {
    const content = readIfPresent(root, file);
    if (content === null) {
      violations.push(violation(file, "governance-file", `required file ${file} is missing`));
    } else if (content.trim() === "") {
      violations.push(violation(file, "governance-file", `required file ${file} is empty`));
    } else {
      present.add(file);
    }
  }

  if (present.has(".github/dependabot.yml")) {
    violations.push(...checkDependabot(readFileSync(path.join(root, ".github/dependabot.yml"), "utf8")));
  }
  if (present.has(".github/CODEOWNERS")) {
    violations.push(...checkCodeowners(readFileSync(path.join(root, ".github/CODEOWNERS"), "utf8")));
  }
  return violations;
}
