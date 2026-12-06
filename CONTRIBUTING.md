# Contributing to opencode-release-kit

This repository holds shared release and merge-gate automation that other repositories pin by commit SHA, so changes are held to a high bar.

## Ground rules

1. **Conventional-commit PR titles.** `type(scope)!: description` with type one of `feat fix perf docs test chore refactor ci build style revert`; `!` marks a breaking change. The `pr-title` check enforces it. Commit subjects follow the same format.
2. **TDD.** Write the failing test first and capture the failure, then write the smallest implementation that makes it pass. Tests assert behavior, include negative cases, and must be able to fail. No placeholder tests, no always-true assertions.
3. **One PR at a time.** Keep each PR to one concern; keep diffs lean. Workflows, `package.json` and lock files, hooks, `.github/**`, and security config are critical files: every one is listed in the PR's changes manifest.
4. **Draft first.** Open the PR as a draft; mark it ready only when every check is green on the head commit.
5. **Verdict panel.** Before merge, the change is reviewed by independent judges (code, tests, docs, security, changes-manifest/scope). Findings are fixed in the PR, not waived. The planned verdict gate will enforce this mechanically.
6. **Hooks are never bypassed.** No `--no-verify`, no skipped hooks, no suppression annotations (`# noqa`, `eslint-disable`, `nosec`, ...), no weakened security or linter config. If a check fails, fix the cause; if you believe it is a false positive, ask the owner.
7. **No secrets, no fallbacks.** Credentials come from AWS SSM at runtime. Test crypto material is generated at runtime. Code fails fast with a clear message; no silent failures and no fallback logic. No `sleep` for synchronization; wait on conditions.
8. **Logic lives in tested modules.** Scripts are ESM `.mjs` with `node:test` tests; workflows and composite actions are thin callers. Configuration comes from inputs and environment variables, not literals.

## Workflow rules (enforced by `npm run check:workflows`)

- Pin every `uses:` to a full 40-hex commit SHA with a trailing `# vX.Y.Z` comment (resolve a tag with `gh api repos/<owner>/<repo>/git/ref/tags/<tag>` and dereference annotated tags).
- `shell: bash` on every `run:` step; `set -euo pipefail` in multi-line scripts.
- `permissions: {}` at the workflow top, least privilege per job.
- Never put `${{ github.event.* }}` or `${{ github.head_ref }}` inside a `run:` script; pass it through `env:`.
- No `pull_request_target` workflow may check out PR code.
- `actionlint.yml` has no `paths` filter, so the required check always reports.
- Public repository: GitHub-hosted runners (`ubuntu-latest`) and free features only.

## Setup

```sh
git clone https://github.com/matthew-dresden/opencode-release-kit.git
cd opencode-release-kit
npm ci
```

`npm ci` installs the single pinned dev dependency and the git hooks (`core.hooksPath=githooks`); the hooks need gitleaks on `PATH`.

## Before opening or updating a PR

```sh
npm test
npm run test:hooks
npm run lint
npm run check:license
npm run check:workflows
sh scripts/security/scan-history.sh
```

Update the docs in the same PR as the code: README, this file, `scripts/security/README.md`.

## Dependencies

The runtime has no dependencies. The `yaml` dev dependency is pinned exactly and updated through Dependabot PRs (`chore(deps)`); adding another dependency needs a justification in the PR body, because dependency manifests are critical files.

## Releases

`package.json` `version` is owned by release automation (the `version-immutability` check rejects manual edits); `CHANGELOG.md` is generated from conventional commits. Do not edit either by hand.

## Reporting vulnerabilities

Privately, see [SECURITY.md](SECURITY.md). Never in a public issue.

## License

By contributing you agree your contribution is licensed under Apache-2.0.
