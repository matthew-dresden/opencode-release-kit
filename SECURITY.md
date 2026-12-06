# Security Policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub private vulnerability reporting:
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
  PR), and GitHub secret scanning with push protection. See
  [`scripts/security/README.md`](scripts/security/README.md).
- If you find a secret in this repository, report it privately as above. Do not
  rewrite history yourself; purging is an owner decision.

## Workflow hardening

The policy gate (`npm run check:workflows`, CI job `workflow-policy`) enforces,
for every workflow: actions pinned to full commit SHAs, `shell: bash` on every
run step, declared least-privilege `permissions`, no `${{ github.event.* }}`
interpolation inside `run:` scripts, and no checkout of PR-controlled code in a
`pull_request_target` workflow.
