// Workflow and governance policy checks, as pure functions over file text
// (plus the small filesystem walkers that feed them).
//
// Used by tests/workflow-policy*.test.mjs (positive: the real repository;
// negative: deliberately bad fixtures) and by scripts/check-workflows.mjs
// (the `npm run check:workflows` gate and the CI `workflow-policy` job).
//
// Every checker returns an array of violations
//   { file, rule, message }
// and throws (fail fast) when its input cannot be interpreted at all, so an
// unparseable workflow can never read as "no violations". That includes a
// workflow whose `on` cannot be read: missing, null, a number or a boolean; an
// empty or whitespace-only string; `[]` or `{}`; a list holding any entry that
// is not a non-empty string; a mapping that resolves to no trigger name once
// its merge keys are expanded; a mapping with a blank key; or a `<<` merge key
// whose value is not a mapping or a list of mappings. The error names the file.
//
// Scope: every .yml/.yaml file directly in .github/workflows (extension in any
// case) is a workflow, whatever its name, and every action file (named
// action.yml or action.yaml, in any case: the one directly in the repository
// root, and any anywhere under actions/ or .github/, so .github/actions/** and
// anything below a subdirectory of .github/workflows/ too) gets the step rules
// (pins, shell, injection, checkout credentials, curl hardening); workflows
// additionally get the job-level rules (permissions, runners, secrets,
// privileged triggers, merge keys in `on`). A workflow with a top-level `runs`
// key is a violation (rule runs-in-workflow: a workflow is not an action), and
// one named like an action file directly in .github/workflows (a hybrid, because
// `uses: ./.github/workflows` would run it as an action) is scanned as a
// workflow AND, when it has that `runs` key, through the action rules too
// (reported under its .github/workflows/<name> path); without a `runs` key it is
// a plain workflow. Only composite actions may live there: an action whose
// `runs.using` is not `composite` (compared in any case) is a violation (rule
// non-composite-local-action) because node and docker action code is not
// scanned, and a missing or non-string `runs.using` throws. The two roots
// (ACTION_SEARCH_ROOTS) are searched with no directory skipped (a composite
// action below a node_modules directory is still scanned), any symbolic link in
// them, and a root-level link named like an action file, is a violation (rule
// symlink-in-action-roots; a link is never followed), and every local
// `uses: ./...` (step or job, workflow or composite action) must resolve to a
// path inside one of the roots (rule local-action-outside-scan) and must not
// contain a backslash (a Windows path separator that could hide a path outside
// them), because nothing outside them is scanned; one that resolves exactly to
// .github/workflows (`./.github/workflows`, with or without a trailing slash or
// dot) is rule local-action-in-workflows, while `./.github/workflows/<name>.yml`
// reusable-workflow references stay allowed. The required workflow files must
// also emit the status checks the branch ruleset requires
// (REQUIRED_WORKFLOW_CHECKS), checkCodeowners simulates GitHub's CODEOWNERS
// matching over the critical paths (see the CODEOWNERS section), and
// checkRepository can validate the RELEASE_BOT_LOGIN repository variable
// (checkReleaseBotLogin).
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { parse, parseDocument } from "yaml";

// The workflow files the repository must always ship, each with the status-check
// names the branch ruleset requires it to emit. A job emits its `name:` (else
// its job id); a name holding `${{ matrix.<key> }}` is expanded over the literal
// values of that matrix key, one check per value. A job that is a reusable-
// workflow caller (`uses:`), a matrix job whose name has no matrix reference or
// that has no name at all, or a matrix-named job whose matrix has an `exclude`
// emits nothing (fail closed). Matching is by name only: a job-level `if:` that
// skips a required job, or `continue-on-error` on it (it can fail without
// failing the check), is reviewed by hand.
export const REQUIRED_WORKFLOW_CHECKS = {
  "ci.yml": ["pr-title", "lint", "test", "license-check", "workflow-policy", "version-immutability"],
  "actionlint.yml": ["actionlint"],
  "security.yml": ["gitleaks secret scan"],
  "codeql.yml": ["analyze (javascript-typescript)", "analyze (actions)"],
};

// The workflow files the repository must always ship (the keys above).
export const REQUIRED_WORKFLOWS = Object.keys(REQUIRED_WORKFLOW_CHECKS);

// The CODEOWNERS file, relative to the repository root.
const CODEOWNERS_FILE = ".github/CODEOWNERS";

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
  CODEOWNERS_FILE,
  ".github/dependabot.yml",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/ISSUE_TEMPLATE/bug_report.md",
  ".github/ISSUE_TEMPLATE/feature_request.md",
  ".github/ISSUE_TEMPLATE/config.yml",
  "githooks/pre-commit",
  "githooks/pre-push",
  "scripts/security/install-hooks.sh",
  "scripts/security/scan-history.sh",
  "scripts/security/scan-push-range.sh",
  "scripts/security/README.md",
];

// Dependabot ecosystems that must be covered for the root directory.
export const REQUIRED_DEPENDABOT_ECOSYSTEMS = ["github-actions", "npm"];

// What CODEOWNERS must name explicitly (beyond the `*` default), each with at
// least one owner on an explicit line.
// Directories: accepted as `dir`, `/dir`, `dir/` and `dir/**`.
export const CODEOWNERS_CRITICAL_PATHS = [".github", "infra", "actions"];
// The gate itself (the policy and its CLI) and the gitleaks baseline (whose
// growth is an owner-approved change): accepted ONLY as the exact path, with
// or without the leading `/`; `/file/` and `/file/**` are directory forms
// that GitHub never applies to a file.
export const CODEOWNERS_CRITICAL_FILES = [".gitleaks-baseline.json", "scripts/check-workflows.mjs", "scripts/workflow-policy.mjs"];
// The path segment of the representative probe path under each critical
// directory (a stand-in for "some file there"; see CODEOWNERS_SIMULATED_PATHS).
export const CODEOWNERS_CRITICAL_PROBE = "probe";
// The concrete paths whose effective owner the CODEOWNERS simulation computes
// (every rule evaluated in order, last match wins): the two gate scripts, the
// gitleaks baseline, CODEOWNERS itself, every required workflow file, the
// package files, and one probe path under each critical directory. For each,
// the last matching rule must carry a valid owner and no ownerless rule may
// sit after its pin (see checkCodeowners).
export const CODEOWNERS_SIMULATED_PATHS = [
  ...CODEOWNERS_CRITICAL_FILES,
  CODEOWNERS_FILE,
  ...REQUIRED_WORKFLOWS.map((name) => `.github/workflows/${name}`),
  "package.json",
  "package-lock.json",
  `.github/${CODEOWNERS_CRITICAL_PROBE}`,
  `actions/${CODEOWNERS_CRITICAL_PROBE}/action.yml`,
  `infra/${CODEOWNERS_CRITICAL_PROBE}`,
];

// The repository variable naming the release bot, whose pull requests are
// exempt from the version-immutability job in ci.yml. Unset means nobody is
// exempt; a set value must be a GitHub App bot login (`<slug>[bot]`: the slug
// is letters, digits and single hyphens, not starting or ending with a hyphen).
export const RELEASE_BOT_LOGIN_VARIABLE = "RELEASE_BOT_LOGIN";
export const RELEASE_BOT_LOGIN_PATTERN = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*\[bot\]$/;

// Triggers denied by default. Selection criterion: an event is denied when
//   (P) it runs in the base repository's context, with its secrets and a
//       write-capable token (for most denied events that is the default
//       branch; for pull_request_target it is the pull request's base branch,
//       not strictly the default branch), AND
//   (Q) it can be caused by, or carries free text from, an OUTSIDE actor:
//       anyone who is not a repository collaborator (a fork contributor, an
//       issue or comment author, any GitHub user, a wiki editor).
// P and Q both hold for pull_request_target, workflow_run, issue_comment,
// issues, discussion, discussion_comment, gollum, fork and watch.
// Denied DEFENSIVELY: denied although the criterion is not strictly met as
// defined (review events: P not met as defined; repository_dispatch: Q not met):
//   - pull_request_review and pull_request_review_comment: same-repository runs
//     get secrets and a write-capable token, but they run on the pull request
//     merge ref (refs/pull/<n>/merge), the same context as pull_request, so P
//     is not met as defined; any GitHub user can author the review text.
//   - repository_dispatch: P holds; Q fails because sending it needs write
//     access, but its client_payload is free text.
// A workflow using one is denied unless its file base name is in the allowlist
// below.
// Deliberately NOT denied (the list is not exhaustive; others, such as public,
// deployment and project, are not denied either):
//   - P fails: pull_request (fork-safe: no secrets, read-only token).
//   - Q fails (no outside actor can cause the event or supply its text):
//     events that need a collaborator or an app (push, create, delete,
//     release, workflow_dispatch, label and milestone (the triage role is
//     required), check_run, check_suite, status, deployment_status and
//     registry_package) and events no outside actor can cause (schedule,
//     workflow_call, merge_group).
export const PRIVILEGED_TRIGGERS = [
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

// Workflow file base names under .github/workflows that the owner approved for
// a privileged trigger. EMPTY today. Growing it is an owner-approved, reviewed
// change, exactly like the gitleaks baseline; it is never a way to silence a
// finding, and an allowlisted workflow is still subject to the checkout rules.
export const PRIVILEGED_TRIGGER_ALLOWLIST = [];

// YAML merge key: it can pull triggers into `on` through an alias.
const MERGE_KEY = "<<";

const GITLEAKS_BASELINE_FILE = ".gitleaks-baseline.json";
const GITLEAKS_CONFIG_FILE = ".gitleaks.toml";
const GITLEAKS_IGNORE_FILE = ".gitleaksignore";
// Assembled at runtime so this file never contains the marker itself.
const INLINE_ALLOW_MARKER = ["gitleaks", "allow"].join(":");

// The directories (relative to the repository root) searched, recursively, for
// composite action files. The repository root's own action file (see
// ACTION_FILE_NAMES) is scanned too, but only that file, not the root directory.
export const ACTION_SEARCH_ROOTS = ["actions", ".github"];
// The file names (matched in any case) of an action: the policy scans them
// under the search roots at any depth and directly in the repository root.
export const ACTION_FILE_NAMES = ["action.yml", "action.yaml"];
// `runs.using` of the only kind of action the policy reads (compared in any case).
const COMPOSITE_USING = "composite";
// The top-level key an action file carries (its `runs` block).
const ACTION_RUNS_KEY = "runs";
// Relative to the repository root. Every .yml/.yaml file directly in it is a
// workflow, whatever its name. One named like an action file (ACTION_FILE_NAMES)
// is ALSO an action when it has a top-level `runs` key, because
// `uses: ./.github/workflows` would run it as one: the action rules then apply
// to it too (a hybrid, see checkRepository). Deeper files are only actions.
const WORKFLOWS_DIRECTORY = ".github/workflows";
const LOCAL_ACTION_PREFIX = "./";
const WORKFLOW_FILE = /\.ya?ml$/i;
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);

// owner/repo[/path]@<40 lowercase hex>
const ACTION_PIN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^@\s]+)?@[0-9a-f]{40}$/;
const DOCKER_DIGEST = /^docker:\/\/\S+@sha256:[0-9a-f]{64}$/;
// A container or service image: name[:tag]@sha256:<64 lowercase hex>
const IMAGE_DIGEST = /^\S+@sha256:[0-9a-f]{64}$/;
// A trailing comment such as `# v4.1.2`, `# v4`, `# v1.2.3-rc.1 (note)`.
const VERSION_COMMENT = /^\s*v\d+(?:\.\d+)*(?:[-+][\w.]+)?(?:\s|$)/;
const EXPRESSION = /\$\{\{([\s\S]*?)\}\}/g;

// Expression contexts an attacker (a PR author, an issue author, a branch
// name, a workflow_dispatch caller) controls. Matched on the normalized
// expression (lower-cased, `['x']` brackets rewritten to `.x`).
//   - github.event and everything under it, or the whole object
//   - github.head_ref / ref_name / ref / actor / triggering_actor
//   - inputs (any form)
//   - the bare github object (toJSON(github)); this also covers dynamic
//     github[...] indexing, since `github` is then not followed by a dot
//   - env.*, steps.*.outputs.* and needs.*.outputs.*, and the bare env / steps /
//     needs objects: `${{ }}` is expanded into the script text before the shell
//     runs, so a value that was copied through env: or a step output is the
//     same injection (env: T: ${{ github.event.pull_request.title }} followed by
//     run: echo "${{ env.T }}" is exploitable). The safe pattern is to pass the
//     value through the step's own env: and read it as "$VAR".
// Deliberately NOT flagged: matrix.* (literals from the workflow file itself),
// and the fixed-vocabulary fields steps.*.outcome / .conclusion and
// needs.*.result, which carry no free text.
const UNTRUSTED_CONTEXTS = [
  /\bgithub\.event\b/,
  /\bgithub\.(?:head_ref|ref_name|ref|actor|triggering_actor)\b/,
  /\binputs\b/,
  /\bgithub\b(?!\.)/,
  /(?<![.\w])env\b/,
  /(?<![.\w])(?:steps|needs)\b(?!\.[\w-]+\.(?:outcome|conclusion|result)\b)/,
];
// Values derived from other steps or jobs could carry a PR-controlled ref.
const DERIVED_CONTEXT = /(?<![.\w])(?:env|steps|needs)\b/;
const PR_HEAD_REF = /github\.event\.pull_request\.(?:head|merge)|github\.head_ref|refs\/pull\/|\bpull\/[^\s/]+\/(?:head|merge)\b|github\.event\.workflow_run\.head/;
const PR_HEAD_REPOSITORY = /\.head\.repo|head_repository/;
const PATH_FILTER_KEYS = ["paths", "paths-ignore"];
// GitHub-hosted runner labels only (public repository policy).
const HOSTED_RUNNER = /^(?:(?:ubuntu|windows|macos)-(?:latest|\d+(?:\.\d+)*)(?:-(?:arm(?:64)?|xlarge|large|intel))*|ubuntu-slim)$/i;
const MATRIX_EXPRESSION = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/;
// Every `${{ matrix.<key> }}` inside a longer text (a job name).
const MATRIX_REFERENCE = /\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g;
const MATRIX_EXCLUDE_KEY = "exclude";
const CURL_COMMAND = /(?:^|[;&|(`]|\$\()\s*(?:\w+=\S*\s+)*(?:\S*\/)?curl(?:\s|$)/;
const GH_PR_CHECKOUT = /(?:^|[;&|(`]|\$\()\s*(?:\w+=\S*\s+)*gh\s+pr\s+(?:checkout|co)(?:\s|$)/;
const GIT_PR_COMMAND = /(?:^|[;&|(`]|\$\()\s*(?:\w+=\S*\s+)*git\s+(?:fetch|checkout|switch|pull|merge)\s/;
// The stdin-body form of `gh secret set`: a body flag whose value is exactly
// one dash (bare, quoted, equals-attached, or the attached short form). When
// the stdin pipe fails, the form silently stores a literal "-" as the
// secret - the 2026-12-16 production incident that stored `-` as GH_APP_ID.
const GH_SECRET_SET = /(?:^|[;&|(`]|\$\()\s*(?:\w+=\S*\s+)*(?:\S*\/)?gh\s+secret\s+set(?:\s|$)/;
const SECRET_SET_STDIN_BODY = /(?:^|\s)(?:--body|-b)(?:=|\s+)?"?-"?(?=$|[\s;|&)`])/;
const CURL_PROTO = /--proto\s+['"]?=https['"]?(?=\s|$)/;
const CURL_TLS = /--tlsv1\.[23](?=\s|$)/;
const CODEOWNER = /^(?:@[\w.-]+(?:\/[\w.-]+)?|[^@\s]+@[^@\s]+\.[^@\s]+)$/;

function violation(file, rule, message) {
  return { file, rule, message };
}

const isActionFileName = (name) => ACTION_FILE_NAMES.includes(name.toLowerCase());

function isMapping(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseYaml(file, text) {
  try {
    return parse(text);
  } catch (error) {
    throw new Error(`${file}: invalid YAML: ${error.message}`);
  }
}

function parseYamlDocument(file, text) {
  const document = parseDocument(text);
  if (document.errors.length > 0) {
    throw new Error(`${file}: invalid YAML: ${document.errors[0].message}`);
  }
  return document;
}

function unreadableTrigger(file) {
  return new Error(`${file}: workflow has no readable "on" trigger (string, list or mapping)`);
}

// The sources a merge key's value names: one mapping or a list of mappings.
function mergeSources(file, value) {
  const sources = Array.isArray(value) ? value : [value];
  if (!sources.every(isMapping)) {
    throw new Error(`${file}: workflow "on" merge key "${MERGE_KEY}" must hold a mapping or a list of mappings`);
  }
  return sources;
}

// The keys of an `on` mapping, with the keys contributed through merge keys
// expanded (`seen` guards against an alias cycle).
function mappingTriggerNames(file, mapping, seen) {
  if (seen.has(mapping)) return [];
  seen.add(mapping);
  return Object.entries(mapping).flatMap(([key, value]) =>
    key === MERGE_KEY ? mergeSources(file, value).flatMap((source) => mappingTriggerNames(file, source, seen)) : [key],
  );
}

function listTriggerName(file, entry) {
  if (typeof entry !== "string" || entry.trim() === "") {
    throw new Error(`${file}: workflow "on" list holds an entry that is not a non-empty string (found: ${JSON.stringify(entry)})`);
  }
  return entry;
}

// The trigger names a workflow's `on` holds (string, list or mapping form,
// merge keys expanded). Fails fast on anything else, and on an empty string,
// list or mapping: a workflow without a readable trigger must never read as
// "no privileged trigger".
function triggerNames(file, on) {
  let names;
  if (typeof on === "string") names = [on];
  else if (Array.isArray(on)) names = on.map((entry) => listTriggerName(file, entry));
  else if (isMapping(on)) names = mappingTriggerNames(file, on, new Set());
  else throw unreadableTrigger(file);
  if (names.length === 0 || names.some((name) => name.trim() === "")) throw unreadableTrigger(file);
  return names;
}

// The privileged triggers a workflow uses, in PRIVILEGED_TRIGGERS order, each
// once. Matched case-insensitively and with surrounding whitespace trimmed, so
// an unusual spelling fails closed.
function privilegedTriggersIn(file, on) {
  const used = new Set(triggerNames(file, on).map((name) => name.trim().toLowerCase()));
  return PRIVILEGED_TRIGGERS.filter((trigger) => used.has(trigger));
}

function normalizeExpression(text) {
  return text.toLowerCase().replace(/\[\s*(['"])([^'"]*)\1\s*\]/g, ".$2");
}

// The `${{ ... }}` expressions in a text, whitespace collapsed to single spaces.
function expressionsIn(text) {
  return [...text.matchAll(EXPRESSION)].map((match) => match[1].replace(/\s+/g, " ").trim());
}

const matchesAny = (patterns, expression) => {
  const normalized = normalizeExpression(expression);
  return patterns.some((pattern) => pattern.test(normalized));
};

// Script lines with backslash continuations joined.
const logicalLines = (script) => script.replace(/\\\r?\n/g, " ").split(/\r?\n/);

const untrustedExpressions = (script) => expressionsIn(script).filter((expression) => matchesAny(UNTRUSTED_CONTEXTS, expression));

const usesOf = (step) => (typeof step.uses === "string" ? step.uses.toLowerCase() : "");
const isCheckout = (step) => usesOf(step).startsWith("actions/checkout@");

// The steps (and reusable-workflow jobs carrying `uses`) a document holds, as
// { label, path, node } so rules can report a label and read YAML comments.
function stepEntries(prefix, stepsPath, steps) {
  if (!Array.isArray(steps)) return [];
  return steps
    .map((step, index) => ({
      label: `${prefix} step ${isMapping(step) && step.name ? `"${step.name}"` : `#${index + 1}`}`,
      path: [...stepsPath, index],
      node: step,
    }))
    .filter((entry) => isMapping(entry.node));
}

function workflowEntries(doc) {
  const entries = [];
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    if (!isMapping(job)) continue;
    entries.push({ label: `job "${jobId}"`, path: ["jobs", jobId], node: job, isJob: true });
    entries.push(...stepEntries(`job "${jobId}"`, ["jobs", jobId, "steps"], job.steps));
  }
  return entries;
}

// The repository-relative path a local `uses: ./...` reference resolves to (as
// a POSIX path, no leading `./`, no trailing slash).
const resolveLocalReference = (value) => path.posix.normalize(value.slice(LOCAL_ACTION_PREFIX.length)).replace(/\/+$/, "");

// Whether a normalized repository-relative path (no leading `./`) is one of the
// action search roots or below one.
function isInActionRoots(relPath) {
  return ACTION_SEARCH_ROOTS.some((root) => relPath === root || relPath.startsWith(`${root}/`));
}

function checkPins(file, document, entries) {
  const violations = [];
  for (const { label, path: entryPath, node } of entries) {
    if (typeof node.uses !== "string") continue;
    const value = node.uses;
    if (value.startsWith(LOCAL_ACTION_PREFIX)) {
      if (value.includes("\\")) {
        violations.push(violation(file, "local-action-outside-scan", `${label} uses the local reference "${value}", which contains a backslash (a Windows path separator): local references are resolved as POSIX paths, so a backslash can hide a path outside the scanned action roots; use forward slashes`));
      } else if (resolveLocalReference(value) === WORKFLOWS_DIRECTORY) {
        violations.push(violation(file, "local-action-in-workflows", `${label} uses the local reference "${value}", which resolves to the workflows directory (${WORKFLOWS_DIRECTORY}): that runs ${WORKFLOWS_DIRECTORY}/${ACTION_FILE_NAMES[0]} as an action, which is not allowed; reference a reusable workflow by its file (./${WORKFLOWS_DIRECTORY}/<name>.yml)`));
      } else if (!isInActionRoots(resolveLocalReference(value))) {
        violations.push(violation(file, "local-action-outside-scan", `${label} uses the local reference "${value}", which resolves outside the scanned action roots: only ${ACTION_SEARCH_ROOTS.map((root) => `${root}/`).join(" and ")} are scanned, so a local action or reusable workflow must live there`));
      }
      continue;
    }
    const pinned = value.startsWith("docker://") ? DOCKER_DIGEST.test(value) : ACTION_PIN.test(value);
    if (!pinned) {
      violations.push(violation(file, "unpinned-action", `${label} uses "${value}": pin it to a full 40-hex commit SHA (docker images to an @sha256 digest)`));
    } else if (!value.startsWith("docker://")) {
      const comment = document.getIn([...entryPath, "uses"], true)?.comment ?? "";
      if (!VERSION_COMMENT.test(comment)) {
        violations.push(violation(file, "missing-version-comment", `${label} uses "${value}": a SHA pin needs a trailing "# vX.Y.Z" version comment on the same line as uses:`));
      }
    }
  }
  return violations;
}

function checkShell(file, entries) {
  return entries
    .filter(({ node }) => node.run !== undefined && node.shell !== "bash")
    .map(({ label, node }) =>
      violation(file, "missing-shell", `${label} has a run script without "shell: bash" (found: ${JSON.stringify(node.shell ?? null)})`),
    );
}

// Scripts a step executes: its run script and any `with.script` input (the
// github-script action and look-alikes evaluate it as code).
function scriptsOf(step) {
  const scripts = [];
  if (typeof step.run === "string") scripts.push(["run script", step.run]);
  if (isMapping(step.with) && typeof step.with.script === "string") scripts.push(["script input", step.with.script]);
  return scripts;
}

function checkInterpolation(file, entries) {
  const violations = [];
  for (const { label, node } of entries) {
    for (const [kind, script] of scriptsOf(node)) {
      for (const expression of untrustedExpressions(script)) {
        violations.push(violation(file, "event-interpolation-in-run", `${label} interpolates "\${{ ${expression} }}" into a ${kind}; pass it through the step's env: and read it as "$VAR"`));
      }
    }
  }
  return violations;
}

function checkCheckoutCredentials(file, entries) {
  return entries
    .filter(({ node }) => isCheckout(node))
    .filter(({ node }) => ![false, "false"].includes(node.with?.["persist-credentials"]))
    .map(({ label }) => violation(file, "checkout-persist-credentials", `${label} checks out without "persist-credentials: false"`));
}

function checkCurl(file, entries) {
  const violations = [];
  for (const { label, node } of entries) {
    if (typeof node.run !== "string") continue;
    for (const line of logicalLines(node.run)) {
      if (CURL_COMMAND.test(line) && !(CURL_PROTO.test(line) && CURL_TLS.test(line))) {
        violations.push(violation(file, "curl-insecure", `${label} runs curl without --proto '=https' and --tlsv1.2: ${line.trim()}`));
      }
    }
  }
  return violations;
}

// The `gh secret set --body -` trap: the stdin-body form stores a literal "-"
// when the stdin pipe fails (the 2026-12-16 production incident: GH_APP_ID
// held the one-character dash), so the kit refuses the form wherever a
// kit-scanned workflow or composite action runs commands - in run scripts and
// `with.script` inputs alike. The working form is the direct argument,
// `--body "value"`.
function checkSecretSetBody(file, entries) {
  const violations = [];
  for (const { label, node } of entries) {
    for (const [kind, script] of scriptsOf(node)) {
      for (const line of logicalLines(script)) {
        if (GH_SECRET_SET.test(line) && SECRET_SET_STDIN_BODY.test(line)) {
          violations.push(violation(file, "secret-set-stdin-body", `${label} runs the ${kind}: ${line.trim()} - the stdin body form stores a literal "-" as the secret when the pipe fails (the 2026-12-16 GH_APP_ID incident); pass the value as the direct argument, --body "value"`));
        }
      }
    }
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
    if (!isMapping(job)) continue;
    if (topLevel === undefined && job.permissions === undefined) {
      violations.push(violation(file, "missing-permissions", `job "${jobId}" has no permissions and the workflow declares none at the top level`));
    }
    if (job.permissions === "write-all") {
      violations.push(violation(file, "write-all-permission", `job "${jobId}" declares "permissions: write-all"; grant only the scopes it needs`));
    }
  }
  return violations;
}

// The literal values a matrix key can take (its list plus include entries), or
// null when they cannot be read from the workflow file.
function matrixValues(job, key) {
  const matrix = job.strategy?.matrix;
  if (!isMapping(matrix)) return null;
  const values = [];
  if (key in matrix) {
    if (!Array.isArray(matrix[key])) return null;
    values.push(...matrix[key]);
  }
  if (Array.isArray(matrix.include)) {
    for (const entry of matrix.include) {
      if (isMapping(entry) && key in entry) values.push(entry[key]);
    }
  }
  return values.length > 0 ? values : null;
}

// runs-on labels with `${{ matrix.key }}` replaced by the matrix's literal
// values; `unresolved` names the first expression that cannot be resolved.
function runnerLabels(job) {
  const labels = [];
  for (const label of Array.isArray(job["runs-on"]) ? job["runs-on"] : [job["runs-on"]]) {
    const matrixReference = typeof label === "string" ? MATRIX_EXPRESSION.exec(label) : null;
    if (matrixReference === null) {
      labels.push(label);
      continue;
    }
    const values = matrixValues(job, matrixReference[1]);
    if (values === null) return { labels, unresolved: { expression: label, key: matrixReference[1] } };
    labels.push(...values);
  }
  return { labels, unresolved: null };
}

function checkRunners(file, doc) {
  const violations = [];
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    if (!isMapping(job) || job["runs-on"] === undefined) continue;
    const { labels, unresolved } = runnerLabels(job);
    if (unresolved !== null) {
      violations.push(violation(file, "non-github-hosted-runner", `job "${jobId}" runs-on "${unresolved.expression}" cannot be resolved to literal labels; declare strategy.matrix.${unresolved.key} as a literal list of GitHub-hosted labels`));
    } else if (!(labels.length > 0 && labels.every((label) => typeof label === "string" && HOSTED_RUNNER.test(label)))) {
      violations.push(violation(file, "non-github-hosted-runner", `job "${jobId}" runs on ${JSON.stringify(labels)}; only literal GitHub-hosted labels (ubuntu-*, windows-*, macos-*, ubuntu-slim) are allowed in this public repository`));
    }
  }
  return violations;
}

function checkContainerImages(file, doc) {
  const violations = [];
  const unpinned = (image) => typeof image !== "string" || !IMAGE_DIGEST.test(image);
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    if (!isMapping(job)) continue;
    if (job.container !== undefined) {
      const image = isMapping(job.container) ? job.container.image : job.container;
      if (unpinned(image)) {
        violations.push(violation(file, "unpinned-container-image", `job "${jobId}" container image ${JSON.stringify(image ?? null)} must be pinned by an @sha256:<64 hex> digest`));
      }
    }
    for (const [name, service] of Object.entries(isMapping(job.services) ? job.services : {})) {
      const image = isMapping(service) ? service.image : undefined;
      if (unpinned(image)) {
        violations.push(violation(file, "unpinned-container-image", `job "${jobId}" service "${name}" image ${JSON.stringify(image ?? null)} must be pinned by an @sha256:<64 hex> digest`));
      }
    }
  }
  return violations;
}

function checkSecretsInherit(file, doc) {
  return Object.entries(doc.jobs)
    .filter(([, job]) => isMapping(job) && job.secrets === "inherit")
    .map(([jobId]) => violation(file, "secrets-inherit", `job "${jobId}" passes "secrets: inherit"; pass only the secrets the called workflow needs`));
}

// A merge key in `on` can hide triggers behind an alias, so it is rejected; the
// triggers it contributes are still evaluated by the rules below.
function checkOnMergeKey(file, doc) {
  triggerNames(file, doc.on);
  if (!isMapping(doc.on) || !Object.hasOwn(doc.on, MERGE_KEY)) return [];
  return [violation(file, "on-merge-key", `workflow ${file} uses a YAML merge key "${MERGE_KEY}" in "on", which can hide triggers behind an alias; spell the triggers out (no merge keys in "on")`)];
}

// Deny-by-default (see PRIVILEGED_TRIGGERS for the criterion): only a workflow
// file base name the owner put in the allowlist may use one.
function checkPrivilegedTriggers(file, doc, privilegedAllowlist) {
  if (privilegedAllowlist.includes(path.basename(file))) return [];
  return privilegedTriggersIn(file, doc.on).map((trigger) =>
    violation(file, "privileged-trigger", `workflow ${file} uses the privileged trigger "${trigger}", which can run in the base repository's context with its secrets and a write-capable token, or carries free text from (or can be caused by) an outside actor (not a repository collaborator); use "pull_request" (no secrets, read-only token for forks) or ask the owner for a PRIVILEGED_TRIGGER_ALLOWLIST entry`),
  );
}

// Defence in depth for an allowlisted workflow: it must still never check out
// PR-controlled code.
function checkPrivilegedTriggerCheckout(file, doc, entries) {
  if (privilegedTriggersIn(file, doc.on).length === 0) return [];
  const violations = [];
  const privileged = "in a workflow with a privileged trigger";
  for (const { label, node } of entries) {
    if (isCheckout(node)) {
      const ref = String(node.with?.ref ?? "");
      const repository = String(node.with?.repository ?? "");
      if (PR_HEAD_REF.test(normalizeExpression(ref))) {
        violations.push(violation(file, "privileged-trigger-checkout", `${label} checks out the PR-controlled ref "${ref}" ${privileged}`));
      }
      if (PR_HEAD_REPOSITORY.test(normalizeExpression(repository))) {
        violations.push(violation(file, "privileged-trigger-checkout", `${label} checks out the PR head repository "${repository}" ${privileged}`));
      }
      for (const [what, value] of [["ref", ref], ["repository", repository]]) {
        if (expressionsIn(value).some((expression) => matchesAny([DERIVED_CONTEXT], expression))) {
          violations.push(violation(file, "privileged-trigger-checkout", `${label} takes the ${what} "${value}" from an env/steps/needs value, which cannot be proven not to be PR-controlled ${privileged}`));
        }
      }
    }
    for (const line of typeof node.run === "string" ? logicalLines(node.run) : []) {
      if (GH_PR_CHECKOUT.test(line) || (GIT_PR_COMMAND.test(line) && PR_HEAD_REF.test(normalizeExpression(line)))) {
        violations.push(violation(file, "privileged-trigger-checkout", `${label} fetches or checks out a PR head ${privileged}: ${line.trim()}`));
      }
    }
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

// A workflow is not an action: a top-level `runs` key belongs to action.yml. In
// a file named like an action file directly in .github/workflows it would make
// the same file a valid action (a hybrid, see checkRepository), so any workflow
// with one is reported.
function checkRunsKey(file, doc) {
  if (!Object.hasOwn(doc, ACTION_RUNS_KEY)) return [];
  return [violation(file, "runs-in-workflow", `workflow ${file} has a top-level "${ACTION_RUNS_KEY}" key, which belongs to an action file (${ACTION_FILE_NAMES.join(" or ")}); a workflow is not an action, remove it`)];
}

function workflowDocument(file, doc) {
  if (!isMapping(doc) || !isMapping(doc.jobs)) {
    throw new Error(`${file}: workflow has no jobs mapping`);
  }
  return doc;
}

// The status-check names a job emits: its `name:` (else its job id), with a
// `${{ matrix.<key> }}` name expanded over that key's literal values. Whatever
// cannot be known from the workflow file emits nothing, so it can never satisfy
// a requirement (fail closed):
//   - a reusable-workflow caller (`uses:`): the checks come from the called
//     workflow and are named `<caller> / <called job>`;
//   - a matrix job whose name has no matrix reference (a literal `name:`) or
//     that has no name: GitHub appends the matrix values (`<name> (<values>)`,
//     `<id> (<values>)`), so the bare name or id is never the check. A job with
//     `strategy:` but no `matrix` is not a matrix job and emits as usual;
//   - a name that is not a string, holds an expression other than one matrix
//     key, or names a matrix key whose values cannot be read or are not scalars;
//   - a matrix-named job whose matrix has an `exclude`: which combinations
//     remain is not resolved here, so the expansion could name a check that is
//     never run.
// Matching is by name only. A job-level `if:` can still skip a job that emits a
// required name, and `continue-on-error` can let it fail without failing the
// check; both are reviewed by hand, not machine-checked.
function emittedCheckNames(jobId, job) {
  if (job.uses !== undefined) return [];
  const matrix = job.strategy?.matrix;
  const bareNames = (name) => (matrix === undefined ? [name] : []);
  if (job.name === undefined) return bareNames(jobId);
  if (typeof job.name !== "string") return [];
  const keys = new Set([...job.name.matchAll(MATRIX_REFERENCE)].map((match) => match[1]));
  if (keys.size === 0) return job.name.includes("${{") ? [] : bareNames(job.name);
  if (keys.size > 1 || (isMapping(matrix) && Object.keys(matrix).some((key) => key.toLowerCase() === MATRIX_EXCLUDE_KEY))) return [];
  const [key] = keys;
  const values = matrixValues(job, key);
  if (values === null) return [];
  return values
    .filter((value) => ["string", "number", "boolean"].includes(typeof value))
    .map((value) => job.name.replace(MATRIX_REFERENCE, () => String(value)))
    .filter((name) => !name.includes("${{"));
}

// One required-job violation per status check the branch ruleset requires that
// no job of this workflow emits. `file` names the workflow in the violation;
// `required` is the list of check names it must emit.
export function checkRequiredJobs(file, text, required) {
  const doc = workflowDocument(file, parseYaml(file, text));
  const emitted = new Set(Object.entries(doc.jobs).flatMap(([jobId, job]) => (isMapping(job) ? emittedCheckNames(jobId, job) : [])));
  return required
    .filter((check) => !emitted.has(check))
    .map((check) =>
      violation(file, "required-job", `workflow ${path.basename(file)} does not emit the required status check "${check}": the branch ruleset requires it, so a job whose name: (or job id when it has no name:) is "${check}" must exist`),
    );
}

function checkSteps(file, document, entries) {
  const stepsOnly = entries.filter((entry) => !entry.isJob);
  return [
    ...checkPins(file, document, entries),
    ...checkShell(file, stepsOnly),
    ...checkInterpolation(file, stepsOnly),
    ...checkCheckoutCredentials(file, stepsOnly),
    ...checkCurl(file, stepsOnly),
    ...checkSecretSetBody(file, stepsOnly),
  ];
}

// All workflow rules over one workflow file's text. `privilegedAllowlist` is
// the set of workflow file base names the owner approved for a privileged
// trigger; it defaults to the (empty) PRIVILEGED_TRIGGER_ALLOWLIST.
export function checkWorkflow(file, text, { privilegedAllowlist = PRIVILEGED_TRIGGER_ALLOWLIST } = {}) {
  const document = parseYamlDocument(file, text);
  const doc = workflowDocument(file, document.toJS());
  const entries = workflowEntries(doc);
  return [
    ...checkSteps(file, document, entries),
    ...checkPermissions(file, doc),
    ...checkRunners(file, doc),
    ...checkContainerImages(file, doc),
    ...checkSecretsInherit(file, doc),
    ...checkOnMergeKey(file, doc),
    ...checkRunsKey(file, doc),
    ...checkPrivilegedTriggers(file, doc, privilegedAllowlist),
    ...checkPrivilegedTriggerCheckout(file, doc, entries.filter((entry) => !entry.isJob)),
    ...checkActionlintTriggers(file, doc),
  ];
}

// The step rules over one composite action's text (`runs.using` is compared in
// any case). Only composite actions may live in the scanned roots: a node or
// docker action's code is not scanned, so such an action is a violation
// (non-composite-local-action). A missing or non-string `runs.using` throws.
export function checkAction(file, text) {
  const document = parseYamlDocument(file, text);
  const doc = document.toJS();
  if (!isMapping(doc) || !isMapping(doc.runs)) {
    throw new Error(`${file}: action has no runs mapping`);
  }
  const { using } = doc.runs;
  if (typeof using !== "string") {
    throw new Error(`${file}: action runs.using must be a string (found: ${JSON.stringify(using ?? null)})`);
  }
  if (using.toLowerCase() !== COMPOSITE_USING) {
    return [violation(file, "non-composite-local-action", `${file} declares runs.using ${JSON.stringify(using)}: only composite actions may live in the scanned roots (the repository root's action file, ${ACTION_SEARCH_ROOTS.map((dir) => `${dir}/`).join(" and ")}), because node and docker action code is not scanned; make it a composite action`)];
  }
  return checkSteps(file, document, stepEntries("composite action", ["runs", "steps"], doc.runs.steps));
}

// dependabot.yml must cover every required ecosystem for the root directory,
// and every update entry must set a cooldown.
export function checkDependabot(text, file = ".github/dependabot.yml") {
  const doc = parseYaml(file, text);
  const updates = (isMapping(doc) && Array.isArray(doc.updates) ? doc.updates : []).filter(isMapping);
  const covers = (entry, ecosystem) =>
    entry["package-ecosystem"] === ecosystem && (entry.directory === "/" || (Array.isArray(entry.directories) && entry.directories.includes("/")));
  const violations = REQUIRED_DEPENDABOT_ECOSYSTEMS.filter((ecosystem) => !updates.some((entry) => covers(entry, ecosystem))).map((ecosystem) =>
    violation(file, "dependabot-ecosystem", `dependabot must cover the "${ecosystem}" ecosystem for directory "/"`),
  );
  for (const entry of updates) {
    const days = entry.cooldown?.["default-days"];
    if (!Number.isInteger(days) || days < 1) {
      violations.push(violation(file, "dependabot-cooldown", `dependabot entry for "${entry["package-ecosystem"]}" must set cooldown.default-days to a positive integer`));
    }
  }
  return violations;
}

// RELEASE_BOT_LOGIN must be unset or empty (nobody is exempt from the
// version-immutability job; GitHub expands an unset repository variable to an
// empty string) or a GitHub App bot login. A human login there would exempt that
// human from the gate. The offending value is echoed JSON-quoted.
export function checkReleaseBotLogin(value, file = RELEASE_BOT_LOGIN_VARIABLE) {
  if (value === undefined || value === null || value === "") return [];
  if (typeof value === "string" && RELEASE_BOT_LOGIN_PATTERN.test(value)) return [];
  return [
    violation(file, "release-bot-login", `${RELEASE_BOT_LOGIN_VARIABLE} must hold the release bot's GitHub App login ending in "[bot]" (for example "my-app[bot]") or be unset; found ${JSON.stringify(value)}`),
  ];
}

// ---------------------------------------------------------------------------
// CODEOWNERS: a simulation that follows GitHub's documented CODEOWNERS syntax.
// The matcher follows GitHub's documentation and has not been verified against
// GitHub itself.
//
// A rule is `pattern owner...`; the LAST rule whose pattern matches a path owns
// it. Patterns are gitignore-style, as GitHub documents them:
//   - a pattern with no slash other than a trailing one (`ci.yml`, `workflows`,
//     `workflows/`, `*.mjs`) matches at any depth; a slash at the start or in
//     the middle anchors the pattern to the repository root (a leading `/` is
//     only the anchor);
//   - a trailing `/` means a directory: everything inside it, recursively, and
//     never a file of that name;
//   - `*` matches any run of characters except `/`, `?` one character except
//     `/`; `**` as a whole segment matches zero or more directories (a leading
//     `**/`, an inner `/**/`) or, as the last segment, everything inside; `**`
//     inside a name behaves like `*`;
//   - a pattern matches a path if it matches the path itself, or an ancestor
//     directory of the path when the pattern's last segment has no glob
//     character (so `/scripts`, `scripts/` and `workflows` own everything
//     below) or the pattern ends with `/` or `/**`. A pattern whose last segment
//     is a glob (`/docs/*`, `*.mjs`) matches only paths themselves: `/docs/*`
//     owns direct children only, and `/*` only top-level entries.
// Matching is case-sensitive. GitHub does not support `[ ]` character classes,
// a leading `!` negation or backslash escapes other than a leading `\#`; the
// simulation cannot evaluate them, so such a pattern is refused (see
// compileCodeownersPattern) and checkCodeowners reports it. Owners are checked
// for presence and syntax only (CODEOWNER); whether an owner exists, or whether
// two lines name different owners, is never verified.
// ---------------------------------------------------------------------------

const CODEOWNERS_GLOBSTAR = Symbol("**");
const CODEOWNERS_GLOB_CHARACTER = /[*?]/;
const REGEXP_SPECIAL = /[.+^${}()|\]\\]/g;
// Pattern syntax GitHub does not evaluate, each with the reason reported.
const CODEOWNERS_UNSUPPORTED_SYNTAX = [
  [(pattern) => pattern.includes("["), "a [ ] character class"],
  [(pattern) => pattern.startsWith("!"), "a leading ! negation"],
  [(pattern) => pattern.includes("\\"), "a backslash escape (only a leading \\# is supported)"],
];

// A path segment with `*` and `?` as wildcards, every other character literal.
function segmentExpression(segment) {
  const source = [...segment.replace(/\*+/g, "*")]
    .map((character) => {
      if (character === "*") return "[^/]*";
      if (character === "?") return "[^/]";
      return character.replace(REGEXP_SPECIAL, "\\$&");
    })
    .join("");
  return new RegExp(`^${source}$`, "u");
}

// Whether the pattern parts match the whole segment list. A `**` part matches
// zero or more segments, but at least one when it is the last part (`a/**`
// owns what is inside `a`, not `a` itself).
function matchSegments(parts, partIndex, segments, segmentIndex) {
  if (partIndex === parts.length) return segmentIndex === segments.length;
  const part = parts[partIndex];
  if (part === CODEOWNERS_GLOBSTAR) {
    const minimum = partIndex === parts.length - 1 ? 1 : 0;
    for (let next = segmentIndex + minimum; next <= segments.length; next += 1) {
      if (matchSegments(parts, partIndex + 1, segments, next)) return true;
    }
    return false;
  }
  return segmentIndex < segments.length && part.test(segments[segmentIndex]) && matchSegments(parts, partIndex + 1, segments, segmentIndex + 1);
}

// Compiles one CODEOWNERS pattern. Returns `{ matches(path) }` for a pattern
// the simulation evaluates (path: repository-relative, forward slashes), or
// `{ unsupported }` naming the syntax it refuses: it never guesses.
export function compileCodeownersPattern(rawPattern) {
  const pattern = rawPattern.startsWith("\\#") ? rawPattern.slice(1) : rawPattern;
  const refused = CODEOWNERS_UNSUPPORTED_SYNTAX.find(([isUnsupported]) => isUnsupported(pattern));
  if (refused !== undefined) return { unsupported: refused[1] };
  const directory = pattern.endsWith("/");
  const body = directory ? pattern.slice(0, -1) : pattern;
  const segments = body.split("/").filter((segment) => segment !== "");
  if (segments.length === 0) return { unsupported: "a pattern with no path segment" };
  const anchored = body.includes("/");
  const last = segments.at(-1);
  const matchesAncestors = directory || last === "**" || !CODEOWNERS_GLOB_CHARACTER.test(last);
  const parts = [...(anchored ? [] : ["**"]), ...segments].map((segment) => (segment === "**" ? CODEOWNERS_GLOBSTAR : segmentExpression(segment)));
  return {
    matches(file) {
      const fileSegments = file.split("/");
      const matchesPrefix = (length) => matchSegments(parts, 0, fileSegments.slice(0, length), 0);
      if (!directory && matchesPrefix(fileSegments.length)) return true;
      if (!matchesAncestors) return false;
      for (let length = 1; length < fileSegments.length; length += 1) {
        if (matchesPrefix(length)) return true;
      }
      return false;
    },
  };
}

// The rules of a CODEOWNERS text, in order: { line, pattern, owned, matches |
// unsupported }. `owned` means every token after the pattern is a valid owner
// (and there is at least one).
function parseCodeownersRules(text) {
  return text.split(/\r?\n/).flatMap((raw, index) => {
    // A trailing comment is cut so its words are never read as owners; a stray
    // line break inside it keeps the whole line (and so fails closed) because
    // "." does not cross it.
    const [pattern, ...owners] = raw.replace(/\s+#.*$/, "").trim().split(/\s+/);
    // A blank line and a comment line (its pattern starts with "#") are no rule.
    if (pattern === "" || pattern.startsWith("#")) return [];
    return [{ line: index + 1, pattern, owned: owners.length > 0 && owners.every((owner) => CODEOWNER.test(owner)), ...compileCodeownersPattern(pattern) }];
  });
}

// A CODEOWNERS pattern without its leading `/` and its trailing `/**` or `/`:
// the spelling of an explicit pin of a directory.
function normalizeOwnedPath(pattern) {
  return pattern.replace(/^\//, "").replace(/(?:\/\*\*|\/)$/, "");
}

const isExactPathPin = (pattern, target) => pattern.replace(/^\//, "") === target;

// Whether `pattern` is an explicit pin spelling for the concrete path: its exact
// path, or an accepted spelling of a critical directory that holds it.
const isExplicitPinFor = (pattern, file) =>
  isExactPathPin(pattern, file) || CODEOWNERS_CRITICAL_PATHS.some((directory) => file.startsWith(`${directory}/`) && normalizeOwnedPath(pattern) === directory);

// A critical directory or gate file must be named by an explicit owned line in
// an accepted spelling (the pin), so a future change to the `*` rule can never
// silently drop review of it.
function checkExplicitPin(file, rules, target, isExplicitForm) {
  if (rules.some(({ pattern, owned }) => owned && isExplicitForm(pattern))) return [];
  return [violation(file, "codeowners-critical-path", `CODEOWNERS must own "${target}" with an explicit line`)];
}

const quotedList = (paths) => paths.map((path_) => `"${path_}"`).join(", ");

function stripMessage({ line, pattern }, overridden, reowned) {
  const head = `CODEOWNERS line ${line} "${pattern}" has no valid owner`;
  const tail = "give it an owner or move it above the explicit lines";
  const reownedClause = `matches ${quotedList(reowned)} after the line that owns ${reowned.length === 1 ? "it" : "them"}, and a later owned line re-owns ${reowned.length === 1 ? "it" : "them"}, which is not enough: an ownerless line below a pin is not allowed`;
  if (reowned.length === 0) return `${head} and overrides ownership of ${quotedList(overridden)} (CODEOWNERS is last-match-wins); ${tail}`;
  if (overridden.length === 0) return `${head} and ${reownedClause}; ${tail}`;
  return `${head} and overrides ownership of ${quotedList(overridden)} (CODEOWNERS is last-match-wins); it also ${reownedClause}; ${tail}`;
}

// For every simulated path, the ownerless rules that matter. The pin of a path
// is the last owned rule that matches it and is an explicit pin spelling for it
// (for a path with none, the last owned rule that matches it). An ownerless
// rule matching the path AFTER its pin is reported, whether it is the path's
// effective rule (it overrides the owner: last match wins) or a later owned
// rule re-owns the path (the line is still a strip of everything it matches
// that the later line does not name). An ownerless rule BEFORE the pin is
// harmless. A path that no owned rule matches is skipped: it was never owned,
// which a missing `*` default (codeowners-default) or a missing pin already
// reports. One violation per ownerless line, listing the paths it affects.
function checkSimulatedOwnership(file, rules) {
  const affected = new Map();
  const note = (index, kind, simulated) => {
    if (!affected.has(index)) affected.set(index, { overridden: [], reowned: [] });
    affected.get(index)[kind].push(simulated);
  };
  for (const simulated of CODEOWNERS_SIMULATED_PATHS) {
    const matching = rules.flatMap((rule, index) => (rule.matches !== undefined && rule.matches(simulated) ? [index] : []));
    const owned = matching.filter((index) => rules[index].owned);
    // No owned rule matches: the path was never owned, which a missing `*`
    // default (codeowners-default) or a missing pin already reports.
    if (owned.length === 0) continue;
    const explicit = owned.filter((index) => isExplicitPinFor(rules[index].pattern, simulated));
    const pin = (explicit.length > 0 ? explicit : owned).at(-1);
    const effective = matching.at(-1);
    for (const index of matching.filter((candidate) => !rules[candidate].owned && candidate > pin)) {
      note(index, index === effective ? "overridden" : "reowned", simulated);
    }
  }
  return [...affected]
    .sort(([a], [b]) => a - b)
    .map(([index, { overridden, reowned }]) => violation(file, "codeowners-critical-path", stripMessage(rules[index], overridden, reowned)));
}

// A rule the simulation cannot evaluate is reported whatever its owners: it
// could strip the owner of a critical path in a way nothing here can see.
function checkUnsupportedPatterns(file, rules) {
  return rules
    .filter(({ unsupported }) => unsupported !== undefined)
    .map(({ line, pattern, unsupported }) =>
      violation(file, "codeowners-unsupported-pattern", `CODEOWNERS line ${line} "${pattern}" uses ${unsupported}, which GitHub does not evaluate as written, and this policy cannot simulate it; rewrite it with the supported syntax (/, *, ?, ** and a leading \\#), because a pattern that is not simulated could silently strip the owner of a critical path`),
    );
}

// CODEOWNERS must own `*`, name the critical directories and gate files with
// explicit owned lines, give every simulated path an effective owner (see
// checkSimulatedOwnership), and use only syntax the simulation can evaluate.
export function checkCodeowners(text, file = CODEOWNERS_FILE) {
  const rules = parseCodeownersRules(text);
  const violations = [];
  if (!rules.some(({ pattern, owned }) => pattern === "*" && owned)) {
    violations.push(violation(file, "codeowners-default", 'CODEOWNERS must contain a "*" rule with at least one owner'));
  }
  for (const directory of CODEOWNERS_CRITICAL_PATHS) {
    violations.push(...checkExplicitPin(file, rules, directory, (pattern) => normalizeOwnedPath(pattern) === directory));
  }
  for (const criticalFile of CODEOWNERS_CRITICAL_FILES) {
    violations.push(...checkExplicitPin(file, rules, criticalFile, (pattern) => isExactPathPin(pattern, criticalFile)));
  }
  violations.push(...checkUnsupportedPatterns(file, rules));
  violations.push(...checkSimulatedOwnership(file, rules));
  return violations;
}

// The gitleaks baseline must stay the empty array. Growing it is a decision
// the owner makes in a reviewed baseline commit, never a way to silence a
// finding.
export function checkGitleaksBaseline(text, file = GITLEAKS_BASELINE_FILE) {
  let baseline;
  try {
    baseline = JSON.parse(text);
  } catch {
    return [violation(file, "gitleaks-baseline", `${file} is not valid JSON; it must be the empty array [] (baseline growth requires owner approval)`)];
  }
  if (!Array.isArray(baseline) || baseline.length > 0) {
    return [violation(file, "gitleaks-baseline", `${file} must be the empty array []; baseline growth is an owner-approved change, never a way to silence a finding`)];
  }
  return [];
}

// .gitleaks.toml must extend the default ruleset: [extend] useDefault = true.
export function checkGitleaksConfig(text, file = GITLEAKS_CONFIG_FILE) {
  let section = null;
  let extendsDefaults = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^(\[\[?)\s*([^\]\s]+)\s*\]\]?\s*(?:#.*)?$/.exec(line);
    if (header) {
      section = `${header[1]}${header[2]}`;
    } else if (section === "[extend" && /^useDefault\s*=\s*true\s*(?:#.*)?$/.test(line)) {
      extendsDefaults = true;
    }
  }
  return extendsDefaults ? [] : [violation(file, "gitleaks-config", `${file} must extend the default rules: "[extend]" with "useDefault = true"`)];
}

// The regular files and the symbolic links under <root>/<relDir> (relative
// paths, forward slashes, sorted by name per directory). A symbolic link is
// listed, never followed. Directories named in `skipped` are not entered.
function walkTree(root, { relDir = "", skipped = SKIPPED_DIRECTORIES } = {}) {
  const entries = readdirSync(path.join(root, relDir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const tree = { files: [], symlinks: [] };
  for (const entry of entries) {
    const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isSymbolicLink()) tree.symlinks.push(rel);
    else if (entry.isDirectory() && !skipped.has(entry.name)) {
      const nested = walkTree(root, { relDir: rel, skipped });
      tree.files.push(...nested.files);
      tree.symlinks.push(...nested.symlinks);
    } else if (entry.isFile()) tree.files.push(rel);
  }
  return tree;
}

// Workflow file names under <root>/.github/workflows (.yml or .yaml in any
// case), sorted.
export function listWorkflowFiles(root) {
  const dir = path.join(root, ".github", "workflows");
  if (!existsSync(dir)) throw new Error(`${dir}: workflows directory is missing`);
  return readdirSync(dir)
    .filter((name) => WORKFLOW_FILE.test(name))
    .sort();
}

// What the action scan covers: the action files and the symbolic links in the
// action search roots, plus the repository root's own action file. No directory
// is skipped inside a root (an action below a node_modules directory is still
// scanned), and a symbolic link (a root itself, a directory or a file, or a
// root-level file named like an action file) is reported and never followed.
// An absent root contributes nothing: the repository ships no actions there.
function scanActionRoots(root) {
  const actions = [];
  const symlinks = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!isActionFileName(entry.name)) continue;
    if (entry.isSymbolicLink()) symlinks.push(entry.name);
    else if (entry.isFile()) actions.push(entry.name);
  }
  for (const dir of ACTION_SEARCH_ROOTS) {
    const stat = lstatSync(path.join(root, dir), { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (stat.isSymbolicLink()) {
      symlinks.push(dir);
      continue;
    }
    const tree = walkTree(root, { relDir: dir, skipped: new Set() });
    actions.push(...tree.files.filter((rel) => isActionFileName(path.posix.basename(rel)) && path.posix.dirname(rel) !== WORKFLOWS_DIRECTORY));
    symlinks.push(...tree.symlinks);
  }
  return { actions: [...new Set(actions)].sort(), symlinks: [...new Set(symlinks)].sort() };
}

// Relative paths (forward slashes, sorted, unique) of every action file, named
// action.yml or action.yaml in any case (ACTION_FILE_NAMES): the one directly in
// <root> itself, and those found recursively under each of ACTION_SEARCH_ROOTS
// (<root>/actions and <root>/.github), with no directory skipped. A file
// directly in .github/workflows is a workflow first, so it is omitted here (one
// nested deeper still counts); checkRepository scans such a file through the
// action rules too when it is a hybrid (see isHybridActionFile). A symbolic link
// is never listed (see scanActionRoots).
export function listActionFiles(root) {
  return scanActionRoots(root).actions;
}

// Whether a workflow file (directly in .github/workflows) is also an action: it
// is named like an action file and has a top-level `runs` key. Such a file is a
// workflow (checkWorkflow reports the key as runs-in-workflow) and, because
// `uses: ./.github/workflows` would run it as an action, it also gets the action
// rules. Without a `runs` key it stays a plain workflow.
function isHybridActionFile(name, text) {
  if (!isActionFileName(name)) return false;
  const doc = parseYaml(name, text);
  return isMapping(doc) && Object.hasOwn(doc, ACTION_RUNS_KEY);
}

function readIfPresent(root, relPath) {
  const full = path.join(root, relPath);
  return existsSync(full) ? readFileSync(full, "utf8") : null;
}

function checkInlineAllowMarkers(root) {
  const { files } = walkTree(root);
  return files
    .filter((rel) => {
      const content = readFileSync(path.join(root, rel));
      return !content.includes(0) && content.includes(INLINE_ALLOW_MARKER);
    })
    .map((rel) => violation(rel, "gitleaks-inline-allow", `${rel} contains an inline gitleaks allow marker; remove the secret instead of suppressing the finding`));
}

// Every check over the repository checked out at <root>. `releaseBotLogin` is
// the value of the RELEASE_BOT_LOGIN repository variable to validate; undefined
// means there is nothing to validate.
export function checkRepository(root, { releaseBotLogin } = {}) {
  const violations = [];
  const workflows = listWorkflowFiles(root);

  for (const required of REQUIRED_WORKFLOWS) {
    if (!workflows.includes(required)) {
      violations.push(violation(`.github/workflows/${required}`, "required-workflow", `required workflow ${required} is missing`));
    }
  }
  for (const name of workflows) {
    const text = readFileSync(path.join(root, ".github", "workflows", name), "utf8");
    violations.push(...checkWorkflow(name, text));
    if (isHybridActionFile(name, text)) {
      violations.push(...checkAction(`${WORKFLOWS_DIRECTORY}/${name}`, text));
    }
    if (Object.hasOwn(REQUIRED_WORKFLOW_CHECKS, name)) {
      violations.push(...checkRequiredJobs(`.github/workflows/${name}`, text, REQUIRED_WORKFLOW_CHECKS[name]));
    }
  }
  const { actions, symlinks } = scanActionRoots(root);
  for (const rel of symlinks) {
    violations.push(violation(rel, "symlink-in-action-roots", `${rel} is a symbolic link in the action scan (the repository root's action file, or anything under ${ACTION_SEARCH_ROOTS.map((dir) => `${dir}/`).join(" or ")}), which the scan never follows; replace it with the real file or directory`));
  }
  for (const rel of actions) {
    violations.push(...checkAction(rel, readFileSync(path.join(root, rel), "utf8")));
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

  const contentChecks = [
    [".github/dependabot.yml", checkDependabot],
    [CODEOWNERS_FILE, checkCodeowners],
    [GITLEAKS_BASELINE_FILE, checkGitleaksBaseline],
    [GITLEAKS_CONFIG_FILE, checkGitleaksConfig],
  ];
  for (const [file, check] of contentChecks) {
    if (present.has(file)) violations.push(...check(readFileSync(path.join(root, file), "utf8")));
  }

  if (existsSync(path.join(root, GITLEAKS_IGNORE_FILE))) {
    violations.push(violation(GITLEAKS_IGNORE_FILE, "gitleaks-ignore-file", `${GITLEAKS_IGNORE_FILE} must not exist; fix the finding instead of ignoring it`));
  }
  violations.push(...checkInlineAllowMarkers(root));
  violations.push(...checkReleaseBotLogin(releaseBotLogin));
  return violations;
}
