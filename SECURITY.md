# Security Policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub private vulnerability reporting (a repository setting the owner enables):
<https://github.com/matthew-dresden/opencode-release-kit/security/advisories/new>.

Do not open a public issue, pull request, or discussion for a vulnerability, and
do not include exploit details or secrets in public channels.

Include: the affected file or action, the SHA you tested, the impact, and
reproduction steps. Expect an acknowledgement; this is a single-maintainer
project, so there is no response-time guarantee.

## Supported versions

Only the current `main` branch is supported. Callers pin to a full commit SHA of
`main`; to receive a fix, update the pinned SHA. Older SHAs are not patched.

## No secrets policy

No secret-shaped material (real, test, or synthetic) is allowed in the code or
the git history, ever.

- Credentials are fetched at runtime from AWS SSM Parameter Store or Secrets
  Manager (gated by AWS SSO); they are never stored in files, workflows, or
  repository settings in this repository.
- Test crypto material and dummy tokens are generated at runtime inside the test.
- Enforcement: the `githooks/` (pre-commit and pre-push, via gitleaks), the
  `security` workflow (baselined full-history gitleaks scan on every push and
  PR), and, as a repository setting, GitHub secret scanning with push protection. See
  [`scripts/security/README.md`](scripts/security/README.md).
- If you find a secret in this repository, report it privately as above. Do not
  rewrite history yourself; purging is an owner decision.

## Workflow hardening

The policy gate (`npm run check:workflows`, CI job `workflow-policy`) mechanically checks:

- in every workflow **and** composite action (step rules): actions pinned to full commit SHAs, `shell: bash` on every run step, no attacker-controllable expression (`github.event.*`, `github.head_ref`, `inputs.*`, and values copied through `env.*`, `steps.*.outputs.*`, `needs.*.outputs.*`) inside `run:` scripts or `with.script`, `persist-credentials: false` on checkouts, and hardened `curl` downloads;
- in workflows **only** (job rules): declared permissions with no write scope at the workflow top level and no `write-all`, GitHub-hosted runners only, no `secrets: inherit`, digest-pinned container and service images, and none of the 12 privileged-context triggers (`pull_request_target`, `workflow_run`, `issue_comment`, `issues`, `discussion`, `discussion_comment`, `pull_request_review`, `pull_request_review_comment`, `repository_dispatch`, `gollum`, `fork`, `watch`) unless the owner approved that workflow file in `PRIVILEGED_TRIGGER_ALLOWLIST` (empty today); even an approved workflow may not check out PR-controlled code;
- beyond those, the gate also enforces: no YAML merge key in `on`, the required jobs of the branch ruleset's status checks, a valid release bot login (`RELEASE_BOT_LOGIN`), the CODEOWNERS pins of the critical directories, the two gate files and `.gitleaks-baseline.json` plus a simulation that follows GitHub's documented CODEOWNERS syntax (last match wins; the matcher has not been verified against GitHub itself) over the concrete critical paths (the gate scripts, `.gitleaks-baseline.json`, CODEOWNERS itself, the required workflows, the package files and a probe path under each critical directory: an ownerless line after the pins that matches one fails, and so does any CODEOWNERS syntax the simulation cannot evaluate: `[ ]`, a leading `!`, a backslash escape), and the reach of local `uses: ./...` actions (inside `actions/` or `.github/` only, never the `.github/workflows` directory itself, no backslash in the path, composite actions only, the repository root's own `action.yml` included in the scan, a workflow with a top-level `runs` key rejected and an action-named file in `.github/workflows` scanned as both a workflow and an action, and no symlink in the scanned places).

The README lists the complete set.

Per-job least privilege beyond "declared, no top-level write, no `write-all`" is a reviewed convention, not machine-checked.

## Repository settings (owner-configured)

These protections are GitHub repository settings, not files in this repository, and are not verified by any check here: private vulnerability reporting, secret scanning and push protection, Dependabot security updates, branch protection and the required status checks, and the tag ruleset.
