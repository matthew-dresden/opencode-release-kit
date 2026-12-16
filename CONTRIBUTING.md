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

The complete list, with the exact behavior, is in the README section "What the workflow policy enforces". In short.

Workflows **and** composite actions get the step rules. A workflow is any `.yml`/`.yaml` file in `.github/workflows/`; an action is any file named `action.yml` or `action.yaml` directly in the repository root or anywhere under `actions/` or `.github/` (for example `.github/actions/<name>/action.yml`; a file directly in `.github/workflows/` is always a workflow, and when it is named `action.yml`/`action.yaml` and has a top-level `runs` key it is also scanned through the action rules, because `uses: ./.github/workflows` would run it as an action). Only composite actions are accepted there: a node or docker action (`runs.using` other than `composite`, any case) is rule `non-composite-local-action`, because its code is not scanned. Both extensions and the action file name match in any case (`CI.YML`, `ACTION.YML`); the policy does not case-fold directory names:

- every `uses:` pinned to a full 40-hex commit SHA with a trailing `# vX.Y.Z` comment on the same line (resolve a tag with `gh api repos/<owner>/<repo>/git/ref/tags/<tag>` and dereference annotated tags); a local `uses: ./...` needs no pin but must resolve to a path inside `actions/` or `.github/` (the only directories scanned; `./tools/x` or `./actions/../tools/x` is rule `local-action-outside-scan`, and so is any local reference with a backslash such as `./actions\x`; `uses: ./.github/workflows` itself is rule `local-action-in-workflows`, while `./.github/workflows/x.yml` reusable-workflow references are fine),
- `shell: bash` on every `run:` step,
- no `${{ github.event.* }}`, `github.head_ref`, `github.ref_name`, `github.ref`, `github.actor`, `inputs.*`, `env.*`, `steps.*.outputs.*`, `needs.*.outputs.*` or bare `github` expression inside a `run:` script or `with.script`; pass the value through the step's own `env:` and read it as `"$VAR"` (`matrix.*` and `steps.*.outcome` / `needs.*.result` are fine),
- `persist-credentials: false` on every `actions/checkout`,
- `curl` with `--proto '=https'` and `--tlsv1.2`,
- no `gh secret set` with the stdin-body form (rule `secret-set-stdin-body`: a body flag whose value is exactly one dash stores a literal `-` as the secret when the pipe fails - the 2026-12-16 GH_APP_ID incident; pass the value as the direct argument, `--body "value"`),

Workflows **only** get the job rules:

- no top-level `runs` key (rule `runs-in-workflow`: a workflow is not an action),
- permissions declared; no write scope at the workflow top level; no `write-all`,
- GitHub-hosted runner labels only (a `${{ matrix.x }}` runner is resolved against the literal matrix values); no `secrets: inherit`,
- container and service images pinned by `@sha256:` digest,
- no privileged-context trigger (`pull_request_target`, `workflow_run`, `issue_comment`, `issues`, `discussion`, `discussion_comment`, `pull_request_review`, `pull_request_review_comment`, `repository_dispatch`, `gollum`, `fork`, `watch`): all are denied by default (use `pull_request`; the README states the criterion (an event is denied when it runs with secrets and a write-capable token in the base repository's context (for most denied events the default branch, for `pull_request_target` the PR base branch) AND an outside actor, not a collaborator, can cause it or supply its text), which three are denied defensively (the review events: same-repository runs get secrets but run on the PR merge ref, so P is not met as defined; `repository_dispatch`: Q is not met), and the events deliberately left out); only an owner-approved `PRIVILEGED_TRIGGER_ALLOWLIST` entry (empty today, a reviewed change like the gitleaks baseline) permits one, and even then no checkout, `gh pr checkout` or PR-ref `git fetch`/`checkout` of PR-controlled code (rule `privileged-trigger-checkout`),
- an unreadable `on` makes the policy throw an error naming the file (missing, null, a number or a boolean; an empty or whitespace-only string; `[]` or `{}`; a list holding any entry that is not a non-empty string; a mapping that resolves to no trigger name after its merge keys are expanded; a mapping with a blank key; or a `<<` merge key whose value is not a mapping or a list of mappings), and no `<<` merge key in `on` (spell the triggers out),
- `actionlint.yml` has no `paths` filter, so the required check always reports.

Repository files:

- the four required workflow files exist and emit the status checks the branch ruleset requires (`pr-title`, `lint`, `test`, `license-check`, `workflow-policy`, `version-immutability`, `actionlint`, `gitleaks secret scan`, `analyze (javascript-typescript)`, `analyze (actions)`; rule `required-job`). A job emits its `name:` or, without one, its job id; a `${{ matrix.<key> }}` name is expanded over the literal matrix values; a job with `uses:`, a matrix job whose name has no matrix reference or that has no name at all, and a matrix-named job whose matrix has an `exclude` (any case) emit nothing (fail closed). Matching is by name only: a job-level `if:` that can skip a required job, or `continue-on-error` that lets it fail without failing the check, is reviewed by hand. Renaming or removing such a job, or dropping a CodeQL language, fails the policy; do it only together with a matching change to the branch ruleset (owner approved),
- `CODEOWNERS` owns the directories `.github`, `infra` and `actions` (as `dir`, `/dir`, `dir/` or `dir/**`) and the files `scripts/workflow-policy.mjs`, `scripts/check-workflows.mjs` and `.gitleaks-baseline.json` (the gate and the gitleaks baseline; the exact path only) with explicit lines, and has an owned `*` rule. The policy then runs a simulation that follows GitHub's documented CODEOWNERS syntax, last-match-wins (gitignore-style: a pattern without a slash matches at any depth, a slash anchors it to the root, a trailing `/` is a directory, `*` and `?` stay inside a path segment, `**` spans directories, `/docs/*` owns direct children only) for the concrete paths in `CODEOWNERS_SIMULATED_PATHS` (the gate scripts, `.gitleaks-baseline.json`, `.github/CODEOWNERS`, the required workflow files, `package.json`, `package-lock.json`, and one probe path under each critical directory): each must still be owned by its last matching line, and no ownerless line (an ownerless `*`, `**`, `*.mjs`, `/scripts/`, `workflows` or `ci.yml`, ...) may come after its pin, even when a later owned line re-owns it. Put new ownerless or broad lines above the pins, or give them an owner. Do not use `[...]` character classes, a leading `!` or backslash escapes (other than a leading `\#`): GitHub does not evaluate them and the simulation cannot, so each is rule `codeowners-unsupported-pattern`. The matcher follows GitHub's documentation and has not been verified against GitHub itself. Owners are checked for presence and syntax only (a later owned line naming another owner is accepted; whether an owner exists is not verified). The README section "What the workflow policy enforces" has the full rules,
- the `RELEASE_BOT_LOGIN` repository variable, which names the release bot exempt from `version-immutability`, is unset or a GitHub App bot login ending in `[bot]` (rule `release-bot-login`). The `workflow-policy` job passes it to `npm run check:workflows` through the step's `env:`, and the CLI reads it from the `RELEASE_BOT_LOGIN` environment variable (exit 0 when the policy holds, 1 on violations). A human login there would exempt that human from the gate, so never set it to one; see the README section "The CLI and `RELEASE_BOT_LOGIN`",
- no symbolic link anywhere under `actions/` or `.github/`, nor a root-level `action.yml`/`action.yaml` link (rule `symlink-in-action-roots`: the scan never follows one), and no directory is skipped there, `node_modules` included,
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

`npm ci` installs the pinned dev dependencies (`yaml`, `@stryker-mutator/core`) and the git hooks (`core.hooksPath=githooks`); the hooks need gitleaks on `PATH`.

## Before opening or updating a PR

```sh
npm test
npm run test:hooks
npm run lint
npm run check:license
npm run check:workflows
sh scripts/security/scan-history.sh
```

The last command is the full-history baselined scan (the CI backstop). The installed pre-push hook runs the same gate scoped to the pushed range (`scripts/security/scan-push-range.sh`, AzDO 2982): unrelated tags and branches that are not ancestors of a pushed tip no longer block a push, and CI still scans full history on the PR run.

Update the docs in the same PR as the code: README, this file, `scripts/security/README.md`.

## Python

The `ci/` modules are python 3, standard library only (no dependencies, no virtualenv). They are an explicit exception to the house rule that python runs through `uv`: they are copied from the sibling repositories with the changes listed in NOTICE, run on the GitHub-hosted runner's system `python3`, and have nothing to install. If a dependency is ever added, switch them to `uv` and add the `pip`/`uv` dependabot ecosystem in the same change.

## Dependencies

The runtime has no dependencies. The dev dependencies (`yaml`, `@stryker-mutator/core`) are pinned exactly and updated through Dependabot PRs (`chore(deps)`, with a cooldown); adding another dependency needs a justification in the PR body, because dependency manifests are critical files.

## Releases

`package.json` `version` is owned by release automation (the `version-immutability` check rejects manual edits). The kit's release workflow (`.github/workflows/release.yml`, see the README) is the automation consumer repositories wire: conventional-commit PR titles rank to the next semver, the release PR carries the bump and the generated changelog block, and the merge is tagged immutably and published with generated notes. This repository does not yet wire the workflow to its own main (the caller wiring is a separate, reviewed change); until it does, `CHANGELOG.md` stays a skeleton. Do not edit the version by hand.

## Reporting vulnerabilities

Privately, see [SECURITY.md](SECURITY.md). Never in a public issue.

## License

By contributing you agree your contribution is licensed under Apache-2.0.
