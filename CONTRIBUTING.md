# Contributing to opencode-release-kit

This repository holds shared release and merge-gate automation that other repositories pin by commit SHA, so changes are held to a high bar.

## Ground rules

1. **Conventional-commit PR titles.** `type(scope)!: description`. The accepted types are:
   - minor bump: `feat`, `perf`, `build`, `ci`, `revert`, `release`, `meta`, `module`
   - patch bump: `fix`, `chore`, `docs`, `style`, `refactor`, `test`

   `!` marks a breaking change. A scope uses letters, digits, `_`, `/` and `-`. The `pr-title` check enforces it (`ci/validate_pr_title.py`). Commit subjects follow the same format.
2. **TDD.** Write the failing test first and capture the failure, then write the smallest implementation that makes it pass. Tests assert behavior, include negative cases, and must be able to fail. No placeholder tests, no always-true assertions.
3. **One PR at a time.** Keep each PR to one concern; keep diffs lean. Workflows, `package.json` and lock files, hooks, `.github/**`, and security config are critical files: every one is listed in the PR's changes manifest.
4. **Draft first.** Open the PR as a draft; mark it ready only when every check is green on the head commit.
5. **Verdict panel.** Before merge, the change is reviewed by independent judges (code, tests, docs, security, changes-manifest/scope). Findings are fixed in the PR, not waived. The planned verdict gate will enforce this mechanically; today it is a review convention.
6. **Hooks are never bypassed.** No `--no-verify`, no skipped hooks, no suppression annotations (`# noqa`, `eslint-disable`, `nosec`, ...), no weakened security or linter config. If a check fails, fix the cause; if you believe it is a false positive, ask the owner.
7. **No secrets, no fallbacks.** Credentials come from AWS SSM at runtime. Test crypto material is generated at runtime. Code fails fast with a clear message; no silent failures and no fallback logic. No `sleep` for synchronization; wait on conditions.
8. **Logic lives in tested modules.** Scripts are ESM `.mjs` with `node:test` tests; workflows and composite actions are thin callers. Configuration comes from inputs and environment variables, not literals.

## Workflow rules

### Enforced by `npm run check:workflows` (fails CI)

The complete list, with the exact behavior, is in the README section "What the workflow policy enforces". In short, for every workflow (and every composite `actions/**/action.yml`):

- every `uses:` pinned to a full 40-hex commit SHA with a trailing `# vX.Y.Z` comment (resolve a tag with `gh api repos/<owner>/<repo>/git/ref/tags/<tag>` and dereference annotated tags),
- `shell: bash` on every `run:` step,
- permissions declared; no write scope at the workflow top level; no `write-all`,
- no `${{ github.event.* }}`, `github.head_ref`, `github.ref_name`, `github.ref`, `github.actor`, `inputs.*` or bare `github` expression inside a `run:` script or `with.script`; pass it through `env:`,
- `persist-credentials: false` on every `actions/checkout`; no checkout of PR-controlled code in a `pull_request_target` or `workflow_run` workflow,
- GitHub-hosted runner labels only; no `secrets: inherit`,
- `curl` with `--proto '=https'` and `--tlsv1.2`,
- `actionlint.yml` has no `paths` filter, so the required check always reports,
- gitleaks hygiene: no `.gitleaksignore`, no inline allow marker, `.gitleaks-baseline.json` stays `[]` unless the owner approves a baseline change, `.gitleaks.toml` keeps `useDefault = true`.

### Convention, reviewed manually (not machine-checked)

- `set -euo pipefail` at the top of multi-line `run:` scripts.
- `permissions: {}` at the workflow top, with each job granting only the scopes it needs (the policy checks only that permissions are declared and that nothing grants `write-all` or a top-level write).
- Free GitHub features only (this is a public repository).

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

## Python

The `ci/` modules are python 3, standard library only (no dependencies, no virtualenv). They are an explicit exception to the house rule that python runs through `uv`: they are copied unchanged from the sibling repositories, run on the GitHub-hosted runner's system `python3`, and have nothing to install. If a dependency is ever added, switch them to `uv` and add the `pip`/`uv` dependabot ecosystem in the same change.

## Dependencies

The runtime has no dependencies. The `yaml` dev dependency is pinned exactly and updated through Dependabot PRs (`chore(deps)`, with a cooldown); adding another dependency needs a justification in the PR body, because dependency manifests are critical files.

## Releases

`package.json` `version` is owned by release automation (the `version-immutability` check rejects manual edits). `CHANGELOG.md` will be generated from conventional commits by the planned release automation; until that lands it is a skeleton. Do not edit the version by hand.

## Reporting vulnerabilities

Privately, see [SECURITY.md](SECURITY.md). Never in a public issue.

## License

By contributing you agree your contribution is licensed under Apache-2.0.
