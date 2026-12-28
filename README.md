# opencode-release-kit

Shared, tested release and merge-gate automation for the opencode plugin repositories (`matthew-dresden/opencode-*`) and the brimcapitalgroup estate and mirror repositories. The kit's purpose is to hold, once, the pieces every one of those repos would otherwise copy.

## Status

This repository ships the foundation (governance files, the repo's own CI, the secret-scanning kit, the PR-title and version-immutability checks, a tested policy gate over workflows and governance files) plus the release-kit units: the **verdict gate** composite action (the dual-gate merge discipline as a required check), the **release scripts** (conventional-commit PR title to semver bump/tag/release notes, immutable tags), the **release workflow** (the reusable App-bot flow: release PR from conventional commits, tag + GitHub release with generated notes), the **mutation report** (the reusable advisory StrykerJS score per pull request, AzDO #2963), and the **CloudFormation template** for the OIDC-to-SSM role (template only; deploying it is a separate, owner-gated step).

**Planned, not present yet** (later changes add them; nothing below exists in the tree today):

- the remaining composite actions (thin, SHA-pinned callers in the consumer repositories are separate units),
- mechanical dependency markers,
- post-merge validation,
- provenance,
- the mutation report's phase 2 (the minimum kill-rate gate - it flips per caller repository once scores stabilize; see [The mutation report](#the-mutation-report)).

## Layout

| Path | State | What it is |
|---|---|---|
| `scripts/workflow-policy.mjs` | present | pure policy checks over workflow, composite-action and governance files |
| `scripts/check-workflows.mjs` | present | CLI over the policy (`npm run check:workflows`; reads the `RELEASE_BOT_LOGIN` environment variable, see below) |
| `scripts/check-license.mjs` | present | Apache-2.0 LICENSE / NOTICE / `package.json` gate |
| `scripts/security/` | present | gitleaks kit: hook installer, pushed-range and full-history scans, hook tests |
| `scripts/release/` | present | the release scripts: conventional-commit parse and semver plan, release-notes generation, the immutable-tag executor, the release-branch publisher, the release-PR orchestrator, the GitHub-release creator, and the opt-in SSH commit signer |
| `actions/verdict-gate/` | present | the verdict gate: composite action + its tested module (the dual-gate merge discipline) |
| `infra/oidc-github-app-ssm.yaml` | present | the OIDC-to-SSM CloudFormation template (template only, never deployed by this repository) |
| `tests/` | present | `node:test` suites (behavior tests, including negative fixtures and refusal matrices) |
| `ci/` | present | python 3 stdlib modules: PR-title validation, version immutability |
| `githooks/` | present | `pre-commit` (staged scan) and `pre-push` (pushed-range baselined scan, AzDO 2982) |
| `.github/workflows/` | present | the repo's own CI, security, actionlint and CodeQL workflows, the verdict-gate demo (`.github/workflows/verdict-gate-demo.yml`, non-required, skipped until `RELEASE_JUDGE_BOT_LOGIN` is declared, armed on the driver-applied `judge-panel-passed` label), the release workflow (`.github/workflows/release.yml`, the reusable App-bot flow callers invoke), the mutation report (`.github/workflows/mutation-report.yml`, the reusable advisory StrykerJS report callers invoke, AzDO #2963), and the secret probe (`.github/workflows/secret-probe.yml`, the reusable post-write shape probe callers invoke after a kit-driven secret write) |
| `actions/` | present | composite actions (the policy scans every `action.yml` under it; only composite actions are accepted) |
| `infra/` | present | CloudFormation templates |

## Using the kit from another repository

Callers pin to a full 40-character commit SHA of this repository's `main`, never to a branch or a tag. The SHA of a change is only known once it has merged to `main`; update the pin after the merge. Dependabot (`github-actions` ecosystem) proposes SHA bumps in the caller.

```yaml
# the verdict gate, pinned to the main SHA that carries it (update after merge)
- uses: matthew-dresden/opencode-release-kit/actions/verdict-gate@<full-40-hex-sha> # <ref or date of that main commit>
  with:
    repo: matthew-dresden/opencode-release-kit
    pr-number: ${{ github.event.pull_request.number }}
    marker: "VERDICT-PANEL: APPROVED"
    writer: ${{ vars.RELEASE_JUDGE_BOT_LOGIN }}
    required-checks: ${{ vars.RELEASE_REQUIRED_CHECKS }}
    token: ${{ secrets.GITHUB_TOKEN }}
```

The release flow is wired the same way, as a reusable-workflow caller on the default branch's push (see [The release workflow](#the-release-workflow)). The caller must restate its own pin as the required `kit-ref` input and ship a shape test that refuses any head where the `uses:` pin and the input disagree - a Dependabot pin bump that skips the input then fails loud instead of skewing the workflow against its scripts:

```yaml
jobs:
  release:
    uses: matthew-dresden/opencode-release-kit/.github/workflows/release.yml@<full-40-hex-sha> # kit main @ <ref or date of that main commit>
    with:
      kit-ref: <full-40-hex-sha> # the same SHA the uses: line above pins
      tag-prefix: v
    secrets:
      app-id: ${{ secrets.GH_APP_ID }}
      app-private-key: ${{ secrets.GH_APP_PRIVATE_KEY }}
```

### The post-Dependabot-merge dispatch path

The push arms answer push events only, so a merge made with the repository's
`GITHUB_TOKEN` (the Dependabot auto-merge plane's merges) fires nothing: a
`GITHUB_TOKEN`-caused event never starts a run, with the documented
`repository_dispatch` and `workflow_dispatch` exceptions. The fleet wiring for
that path is a per-repo dispatch listener that invokes this workflow on the
`release-merge` dispatch the automerge plane emits after a Dependabot pull
request lands - a gate job validates the payload, and the call job pins the
kit and restates the pin as `kit-ref` exactly like the push caller above. The
dispatch arm (`dispatch-release`) runs only on `repository_dispatch`, under
the `release-custody` environment: the caller passes the App credentials by
name (a reusable-workflow call job cannot declare an environment - GitHub's
documented reusable-workflow contract), and the environment-declared job
resolves the environment's secrets, which shadow the repository-level pair.
That is the dispatch path's App-credential custody (the #269 pattern): the
environment's protection rules and its SSM-brokered secret values are
owner-provisioned, and until the provisioning lands the mint fails closed and
the dispatch release is loud, not silent. The payload is free text from
anyone with write access, so it carries no authority: the dispatch arm's
title feeds parses only - the plan module's release-commit parse (a dispatch
is never a release commit; `is-release` true green-skips the arm) and
`release-pr.mjs`'s `--title` re-parse (the gate runs twice by design - the
plan step gates the job and the orchestrator re-parses to refuse a
double-release - and a title that is not a conventional-commit subject is
the typed head-subject refusal, never a write) - and the tag arm has no
dispatch path, so a dispatch can never mint a tag. The signing surface is
not forwarded on the dispatch path: the automerge plane is unsigned by
contract. One rollout-time prerequisite lives outside this repository's
files: the listener's `repository_dispatch` trigger is a privileged trigger
under the estate's workflow policy (denied by default, and the
`PRIVILEGED_TRIGGER_ALLOWLIST` grows only through an owner-approved,
reviewed change), so each fleet repo adopting the listener carries an
owner-approved allowlist entry in its adopted workflow policy at rollout -
the same check that rides every caller's adopted policy.

## The verdict gate

`actions/verdict-gate/` encodes the merge discipline the kit repos run under (CONTRIBUTING.md, "Verdict panel"): green CI alone never merges. The gate passes only when BOTH hold:

1. **The verdict marker.** A comment on the pull request whose body contains the `marker` string AND the full 40-hex sha of the pull request's CURRENT head, authored by the one declared `writer` login (the judge panel's identity; typically a repo variable). The writer's latest marker comment wins, so a re-reviewed head always needs a fresh verdict - a marker from an older head is the typed `marker-head-mismatch` refusal, and a marker from any other login is not a verdict at all (the `no-verdict-marker` refusal names the undeclared writers it saw).
2. **The required checks.** Every name in `required-checks` (comma or newline separated, matched exactly as the workflows emit them) has a check run on the attested head that concluded `success`. Absent, pending and failed checks are three distinct typed refusals (`check-missing`, `check-pending`, `check-failed`), reported in the input's order.

Every violation is one typed line `verdict-gate <component>: <problem>; input=<safe input>; remediation=<action>` - the input segment carries only safe values (the PR number, check names, logins, sha prefixes, the API path; never a token) - and fails the run with exit 1. The module (`verdict-gate.mjs`) is tested through an injected fetch - the refusal matrix (no marker, undeclared writer, wrong head, missing/pending/failed checks, closed PR, API failures, pagination) never reaches the network.

This repository's own CI demonstrates the gate on its own pull requests: `.github/workflows/verdict-gate-demo.yml` calls the local `./actions/verdict-gate` (so the demo exercises the action code of the current head), lists the kit's pull-request checks as its `required-checks` (the advisory mutation-report check is a documented exclusion - see [The mutation report](#the-mutation-report)), and skips until the owner declares `RELEASE_JUDGE_BOT_LOGIN`. Its trigger shape is the one the consumer callers are being moved to (the companion estate change, brimcapitalgroup/opencode-config-mac-dev#265): `pull_request` with types `opened`/`synchronize`/`reopened`/`labeled`, with no label filter and no skip branch beyond the owner-controlled disarm - GitHub's documented required-status-check semantics count a skipped job as Success, so once armed, every event of the declared types runs the gate fail-closed and a duplicate typed refusal is the price of fail-closed. The driver-applied `judge-panel-passed` verdict label is the green-flip moment: the label arms the run, and the marker read through the API still authorizes the pass. The comment-triggered re-run the first consumer callers carried is being retired with this same shape change: it is a zizmor dangerous-triggers finding, the workflow policy denies it, and the estate's measured run record for its caller workflow (32 comment-triggered runs - 26 cancelled by the concurrency group, 5 typed-refusal failures, 1 marker green-flip success) shows the honest case is the untrusted-text surface, not a broken trigger. It is a non-required job; the gate binds when the owner marks it required in branch protection (and the owner must then keep `RELEASE_JUDGE_BOT_LOGIN` set: unsetting it would leave the skip branch in place of a gate). Consumer repositories wire the pinned cross-repository caller instead (see the caller workflows of the opencode-* plugin repositories).

## The release scripts

`scripts/release/` holds the flat-repository release pipeline's tested cores (pure modules; typed errors in the house format; no network in the pure paths):

- **`conventional-commit.mjs`** - the PR-title parse and release plan. The tables match `ci/validate_pr_title.py` exactly (minor: `feat perf build ci revert release meta module`; patch: `fix chore docs style refactor test`; `!` is breaking/major). `planFromTitle` ties the title, the current version and the scope's tag prefix to the next strict-semver version and the tag name:

  ```sh
  node scripts/release/conventional-commit.mjs --title "feat: add export command" --current-version 1.2.3 --tag-prefix v
  # {"type":"feat",...,"bump":"minor","nextVersion":"1.3.0","tag":"v1.3.0"}
  ```

- **`release-notes.mjs`** - the house changelog block (sections in the order Breaking Changes, Added, Fixed, Maintenance; bullets `- <description> (#<number>)`) built from the merged pull requests since the last release tag. The pure core takes the PR list and an explicit date (never a clock); the loader lists merged PRs through the GitHub API with an injected fetch; the CLI reads a PR-list JSON file (`--prs-file`, file mode) or fetches the merged PRs itself (`--repo`, fetch mode - what the release workflow's tag arm runs, with an empty `--since-tag` meaning "every merged pull request": the first release; fetch mode and every write step ride the `RELEASE_KIT_TOKEN` environment - the workflow supplies the minted App token), and optionally rewrites a changelog file (`--changelog`) or writes the bare block (`--out`):

  ```sh
  node scripts/release/release-notes.mjs --version 1.3.0 --date 2026-12-12 --prs-file prs.json --changelog CHANGELOG.md
  ```

- **`tag-release.mjs`** - the immutable-tag executor: the tag is created once; an existing tag at the same sha is an idempotent no-op, and moving an existing tag to another sha is the typed `tag-immutable` refusal. Dry-run by default; `--execute` writes to the API (token from the `RELEASE_KIT_TOKEN` environment, never an argv):

  ```sh
  node scripts/release/tag-release.mjs --repo OWNER/REPO --tag v1.3.0 --sha <full-40-hex>   # dry run
  RELEASE_KIT_TOKEN=... node scripts/release/tag-release.mjs --repo OWNER/REPO --tag v1.3.0 --sha <full-40-hex> --execute
  ```

  Tag grammar: a required prefix ending in `v` (`v` for the repo release tag, `<scope>/v` for scoped ones - the estate release-tag conventions), then strict `MAJOR.MINOR.PATCH`.

- **`commit-signing.mjs`** - the opt-in signed-release-commit capability: the byte-level commit-object builder, the SSH signer (`ssh-keygen -Y sign`, namespace `git`), and the `RELEASE_COMMIT_SIGNING` flag parser the release-PR CLI reads. OFF by default - unsigned behavior is byte-identical until an owner flips the flag; the full contract, key custody, and the per-repo enablement steps live in [The signed-release-commits capability (opt-in)](#the-signed-release-commits-capability-opt-in).

## The secret-write guard, the post-write probe, and the staging-ref cleanup

Three hardening surfaces born from the 2026-12-16 production incident: a `gh secret set --body -` run stored the literal one-character dash as `GH_APP_ID` (the stdin form silently stores `-` as the value when its stdin pipe fails), the mis-stored secret surfaced only at release time, and the staging-ref cleanup path failed on a missing `GH_TOKEN` while every other path had one. The kit's answers, in order:

- **The guard (rule `secret-set-stdin-body`).** `scripts/workflow-policy.mjs` refuses the stdin-body form - a body flag whose value is exactly one dash (`--body -`, `--body "-"`, `--body=-`, `-b -`, `-b=-`, `-b-`) on a `gh secret set` command - in every run script and `with.script` input it scans, in workflows and composite actions alike. The working form is the direct argument:

  ```sh
  gh secret set GH_APP_ID --body "16543210"   # the working form
  gh secret set GH_APP_ID --body -            # the forbidden stdin trap: stores a literal "-" on the failure path
  ```

  The rule is part of `npm run check:workflows`, so a workflow carrying the trap fails the kit's own `workflow-policy` job; the same check rides every caller's adopted policy. The intentional-stdin form (`gh secret set NAME < file`) is not flagged - the trap is the dash VALUE, not stdin itself.

- **The probe (`scripts/release/secret-probe.mjs`, `probe` subcommand).** After any kit-driven secret write, the probe asserts the STORED value's shape - never the value itself: the always-on refusals (empty, the literal one-character dash, whitespace padding, control characters, non-strings), optional length bounds (`--min-length`, `--max-length`), and optional char classes (`--require digits,lowercase,uppercase,hex`; `hex` means every character a hex digit). Every refusal and the one-line ok summary carry masked evidence only (length and per-class counts), so the value never lands in a log. The value rides an environment variable (default `SECRET_PROBE_VALUE`) - it is never an argv flag, and passing one is the typed refusal:

  ```sh
  SECRET_PROBE_VALUE="$GH_APP_ID" node scripts/release/secret-probe.mjs probe --name GH_APP_ID --min-length 6 --require digits
  ```

  `.github/workflows/secret-probe.yml` is the probe as a reusable workflow: the caller binds the stored secret as the `value` secret, names it with `secret-name` (a label), and the job (read-only, `contents: read`, no API calls) runs the CLI probe - failing loud at write time instead of at release time. The kit-ref contract is the release workflow's documented one: pin the file by its full 40-hex commit SHA and pass THAT SAME SHA as the `kit-ref` input, with the caller shipping the shape test that refuses a pin/input disagreement.

- **The staging-ref cleanup (`scripts/release/staging-cleanup.mjs`).** The deletion of a ref under `refs/staging/**` through the REST API, scoped to the staging namespace by construction (anything outside it is the typed `ref-parse` refusal, checked before any call can fire). Token handling is unconditional, never a silent skip: `--execute` reads the `GH_TOKEN` environment first and, when it is truly absent, refuses typed with the exact env fix (`export GH_TOKEN (a token with contents read/write on the repository)`) and exit 1 - the defect this fixes was the cleanup path failing on a missing `GH_TOKEN` while every other path had one. The dry run (the default) needs no token, makes no call, and says exactly what `--execute` would do; `--execute` of an already-absent ref is the idempotent "absent" noop (the release creator's 404-noop precedent); `--output` writes a GITHUB_OUTPUT-style `deleted=true|false`:

  ```sh
  node scripts/release/staging-cleanup.mjs --repo OWNER/REPO --ref staging/release-kit                    # dry run
  GH_TOKEN=... node scripts/release/staging-cleanup.mjs --repo OWNER/REPO --ref staging/release-kit --execute
  ```

Every refusal across the three surfaces is one typed line in the house format `<tool> <component>: <problem>; input=<safe input>; remediation=<remediation>` - the input segment carries only safe values (the secret's NAME, the ref, the API path; never a secret value, never a token).

## The release workflow

The pipeline above is wired end to end by **`.github/workflows/release.yml`**, the reusable App-bot release workflow (AzDO #3133). A caller repository wires it to its default branch's push and pins it by this repository's commit SHA; the workflow executes as the caller, and the caller must restate that same SHA as the required `kit-ref` input so the checked-out release scripts match the workflow the caller invoked. The duplication is deliberate and its guard is a caller-wiring requirement: actionlint - the estate's required check - does not yet know the `job.workflow_*` self-identity context properties that would remove it (suppressing its findings is never an option), so every caller must ship a shape test that refuses any head where the `uses:` pin and the `kit-ref` input disagree (a Dependabot bump that skips the input then fails loud instead of skewing trusted kit code). The two push arms of one release:

- **`release-pr`** (every push that is not a release commit): the conventional commits since the last release tag rank to the highest bump (a fix merged after a feat does not pull the release down), the release branch is published (`scripts/release/release-branch.mjs`: created once at the base, then refreshed - fast-forwarded by construction, never force-moved; a ref that moved under the update is a typed refusal - the 422 of the PATCH GitHub refuses as a non-fast-forward, or the race refusal when the re-read after the patch differs) and the release PR opens with the bumped `package.json` and the house changelog block. Whatever the existing release tip is, every commit the publisher writes carries the tree of the base tip plus the release files, with the previous tip and the base as parents (the base alone when the branch is created or the tip already is the base), so the release PR's diff is exactly the release files and its squash merge changes exactly the release files (it takes the head's tree outright while the base tip is still the merge base) - never a revert of what reached the base after the branch was cut. A refresh carries forward nothing but the release files: a change carried only by the release tip (a hand edit on the bot-owned branch) stays in the branch's history and leaves the PR's diff. An existing tip is left in place (the noop of a re-run) only when its tree is exactly the tree the publisher would build for the current base - the base tip's tree plus the release files; any other tip - one whose tree differs, for example one cut before the base moved, refreshed by an older kit, or hand-edited - is refreshed. A range with no commits opens nothing. The arm's commits are unsigned unless the caller opts in through the workflow's forwarded signing environments - the `RELEASE_COMMIT_SIGNING` flag and identity as `with:` inputs, the `RELEASE_SSH_SIGNING_KEY` key as a `secrets:` entry ([the signed-release-commits capability](#the-signed-release-commits-capability-opt-in)).
- **`tag-release`** (only the release commit's own push, the release PR's squash merge): the immutable tag is created at the pushed commit, the previous release tag is resolved (null on the first release - the notes then list every merged pull request), the notes are generated from the merged pull requests, and the GitHub release is published.

Secrets: the workflow holds none of its own. The caller passes its existing GitHub App credentials (`app-id`, `app-private-key`) as named workflow-call secrets - never `secrets: inherit` - plus the optional `RELEASE_SSH_SIGNING_KEY` of the opt-in signed-release-commit capability (the same rule: a caller-populated named secret, forwarded into the release-PR step's environment only); each arm mints the App token at runtime with the least scopes it needs (`contents: write` for the tag arm, plus `pull-requests: write` for the PR and dispatch arms). The job token stays read-only (`permissions: {}` at the top, `contents: read` per job); every write rides the App token. The release scripts check out no caller code: the release PR is built through the REST API, so no pull-request-controlled tree is ever executed. The push arms self-skip off the `push` event, so a caller that also triggers the workflow on `workflow_dispatch` (the registry-publish path) runs only its own dispatch jobs. The third arm (`dispatch-release`, AzDO #3249) is the reverse: it runs only on the `repository_dispatch` the caller's automerge plane emits after a GITHUB_TOKEN-caused Dependabot merge, under the `release-custody` environment - and the tag arm has no dispatch path, so a dispatch can never mint a tag (see [the post-Dependabot-merge dispatch path](#the-post-dependabot-merge-dispatch-path)).

The release-commit parse every arm reads lives in `scripts/release/release-commit.mjs` (`chore(release): vX.Y.Z`, with or without the squash `(#N)` suffix), and the previous-tag resolution in `scripts/release/previous-release-tag.mjs`. Every module above is tested through injected fetches; no test reaches the network. The OIDC-to-SSM alternative (`infra/oidc-github-app-ssm.yaml`) replaces the stored App credentials with a role assumption; it is a template only - deploying it is an owner-gated step.

**Caller wiring requirements** (the tag arm acts on any push to the base branch whose commit subject parses as a release commit, so the caller's branch settings are part of the security boundary): the caller must protect its base branch (pull requests required, for the release bot and humans alike) and apply tag-protection rulesets matching its release-tag grammar, so a direct push of a release commit cannot trigger the tag arm outside the reviewed release-PR path; it must ship the shape test pinning the `uses:` pin and the `kit-ref` input together; and it passes its existing App credentials as the named secrets - the kit's workflow holds none of its own.

## The mutation report

The mutation report (AzDO #2963, phase 1) is the kit's reusable StrykerJS CI report: every pull request gets a mutation score, a surviving-mutant table in the job summary, and the full JSON/HTML report pair as the `mutation-report` artifact. The run is **advisory by contract**: `thresholds.break` is `null` in the caller's `stryker.config.json`, so a low score never fails the job, and the check is not in any caller's verdict-gate `required-checks` list. Phase 2 of the AzDO item (a minimum kill-rate gate) flips per repo by setting `break` in that repo's config and adding the check name to its `required-checks` - both after scores stabilize, never before.

The goal is concrete: end the judge-by-judge survivor discovery loop. Instead of each judge panel manually probing whether a survived-mutant class exists, the run enumerates the surviving mutants automatically, per pull request, at the head.

Caller wiring requirements (all three are caller-repo files; the workflow reads nothing else):

- `stryker.config.json` at the caller's root: `testRunner: "command"`, `thresholds.break: null`, both reporters under `reports/mutation/`.
- a `test:mutation` npm script whose command is the mutation run's test suite, with `commandRunner.command` set to `npm run test:mutation`. The suite is the caller's fast logic tests, not the whole `npm test`: the command runner executes the full command once per mutant, so a per-second process-spawning suite (repo-control scans, hook arms) would price the run out of CI - and the mutate surface and its test command must grow together (a file added to `mutate` without a suite that exercises it just buys false survivors). The kit's own `tests/mutation-report.test.mjs` pins the config/script equality and that pairing; mirror that shape test in the caller.
- `@stryker-mutator/core` as a devDependency and a committed `package-lock.json` (the workflow installs with `npm ci --ignore-scripts`).

The caller itself is a thin job pinned to this file's full 40-hex SHA, granting its job `contents: read` - exactly what the `mutation-report` job requests (the reusable-workflow nesting rule) - and restating that SHA as the required `kit-ref` input (the summary module belongs to the kit, so the workflow checks the kit out at that ref; the caller must ship a shape test that refuses any head where the `uses:` pin and the `kit-ref` input disagree - the release workflow's documented contract):

```yaml
jobs:
  mutation-report:
    uses: matthew-dresden/opencode-release-kit/.github/workflows/mutation-report.yml@<full-40-hex-sha> # kit main @ <ref or date of that main commit>
    permissions:
      contents: read
    with:
      kit-ref: <full-40-hex-sha> # the same SHA the uses: line above pins
```

The caller's own concurrency group must use a DISTINCT prefix from this workflow's `mutation-report-*` group (`mutation-report-caller-*` is the convention): the `workflow_call` context propagates the caller's `github.event`, so a nested run evaluates this file's group with the caller's pull request number, and a matching prefix deadlocks the run at load - GitHub cancels it with "a deadlock was detected ... between a top level workflow and 'mutation-report'" before any job exists.

Dependabot bumps the action pins inside this workflow (`checkout`, `setup-node`, `upload-artifact`); the kit's own policy tests re-verify the SHA-plus-version-comment shape on every pull request, so a caller inherits the bumped pins only by moving its kit pin.

## The OIDC-to-SSM template

`infra/oidc-github-app-ssm.yaml` is the CloudFormation template for the role GitHub Actions workflows assume (through the GitHub OIDC provider) to read the release kit's SSM parameters - the GitHub App credential material - without any stored secret. The trust boundary is pinned three ways: the OIDC provider ARN is a supplied parameter (never guessed), the audience is `sts.amazonaws.com`, and the subject must match the declared `repo:<owner>/<repo>:<ref>` patterns (comma-separated; every pattern pins the repository AND the ref or environment). The role's only grants are `ssm:GetParameter` and `ssm:GetParameters` on the declared path and its child parameters (the exact path and `<path>/*`; never a string-prefix wildcard, so a sibling like `/opencode-release-kit-other` stays unreadable). **The kit never deploys it**: creating the stack is an owner-gated step, and the caller repositories wire the role ARN through their own gated configuration.

## The signed-release-commits capability (opt-in)

The release PR's commits are built through the REST API (`scripts/release/release-branch.mjs` posts to `/git/commits`), which signs nothing - unsigned bot commits are the estate norm today, and they stay the default. `scripts/release/commit-signing.mjs` adds the opt-in SSH-signed variant: when the flag is on, the kit constructs the exact commit object text GitHub will build server-side, signs it with a dedicated SSH signing key (`ssh-keygen -Y sign`, namespace `git`), and hands the armor to the commit POST as the `signature` field - GitHub adds the `gpgsig` header and the commit carries the **Verified** badge when the key is a verified signing key of the committer identity's account. With the flag off, the commit POST body is byte-identical to the unsigned pipeline's (no author, no committer, no signature; the message keeps its exact current bytes).

The canonicalization contract, byte-level: the signed payload is `tree <40-hex>`, one `parent <40-hex>` per parent in order, `author <name> <email> <epoch> +0000`, `committer <name> <email> <epoch> +0000`, a blank line, then the message with its trailing newline - and the signature covers that text WITHOUT the `gpgsig` header. Dates must be `Z`-suffixed UTC instants (the signing path stamps the release `--date` at its UTC midnight; the kit never reads a clock), because GitHub serializes an instant as `<epoch> <offset>` and the kit must reproduce those exact bytes. The tests prove the whole chain against the real tools on ephemeral keys: a known-key signature verifies through `ssh-keygen -Y verify`, a tampered payload fails, and the signed object text round-trips byte-identically through `git hash-object` / `git cat-file` and verifies through `git verify-commit` (`gpg.format=ssh`) on a scratch repository. The verification verdict is gated, not trusted: on every signing-on release, GitHub's `verification` answer on the created commit must read `verified: true` or the release job refuses typed BEFORE the branch ref moves - an unregistered key, a mismatched identity, or a server-side construction drift is a failed run (nothing points at an unverified commit), never a silent Unverified release. The enablement instruction below is the manual belt-and-braces check on top of that automated gate.

The environment (all read by the release-PR CLI; the key is fetched from AWS SSM at runtime into the step's environment only - it is never an argv, a workflow literal, or a log line, and every refusal redacts any key material a process error could carry):

- `RELEASE_COMMIT_SIGNING` - `1`/`true` enables; unset, empty, `0`/`false` keeps the unsigned default; any other value is a typed refusal (a misconfiguration is never silently off).
- `RELEASE_SSH_SIGNING_KEY` - the OpenSSH private signing key (unencrypted ed25519; a passphrase prompt would hang the release, so the signer detaches stdin and fails fast instead).
- `RELEASE_SIGNING_NAME`, `RELEASE_SIGNING_EMAIL` - the commit identity; the email must be the one the verified signing key is registered under, or GitHub cannot mark the commit Verified.

Key custody and rotation runbook (the owner's, one-time plus per rotation):

1. Mint one dedicated ed25519 key for signing (`ssh-keygen -t ed25519 -N "" -C "release-bot signing key"`) on a trusted machine; it signs commits only and is never used for auth.
2. Register the PUBLIC key as a **Signing Key** on the key-holding account - a USER account (a dedicated machine user is the estate shape), not the release GitHub App: GitHub App bot accounts cannot hold SSH signing keys, and the App token only authorizes the API write. The key-holding user's verified email must be exactly `RELEASE_SIGNING_EMAIL` (Settings → SSH and GPG keys → New SSH key → Signing Key), because GitHub builds the Verified badge from the committer identity's account.
3. Store the PRIVATE key in AWS SSM Parameter Store as a SecureString under the caller's path (the estate's mandatory secrets broker; access rides the AWS SSO login), then validate the stored shape with the kit's probe: `SECRET_PROBE_VALUE="$(aws ssm get-parameter --name <path> --with-decryption --query Parameter.Value --output text)" node scripts/release/secret-probe.mjs probe --name <path> --min-length 80`.
4. Rotation and revocation are per-commit concerns: existing signatures keep verifying against the key registered when they were made, so the order is register the NEW key on the account first, then update the SSM parameter, then revoke the OLD Signing Key on the account. Rolling back to unsigned is unsetting `RELEASE_COMMIT_SIGNING` - the pipeline returns to its byte-identical unsigned behavior.

Turning it on is an owner decision per caller repository (the enforcement flip; deliberately NOT flipped by the kit) - and the plumbing is caller-ready: the reusable release workflow declares the three non-sensitive signing environments on `workflow_call` (`RELEASE_COMMIT_SIGNING`, `RELEASE_SIGNING_NAME`, `RELEASE_SIGNING_EMAIL` as optional string inputs) plus the `RELEASE_SSH_SIGNING_KEY` secret, and forwards all four into the `Open (or refresh) the release pull request` step's environment, so a caller enables signing entirely in its own workflow file - `with:` for the flag and identity, `secrets:` for the key (pass it by name, e.g. `RELEASE_SSH_SIGNING_KEY: ${{ secrets.RELEASE_SSH_SIGNING_KEY }}`; never `secrets: inherit`, which sweeps every secret across the boundary). The key rides the secrets channel, not an input: secrets are masked and never land in the run payload, while an input's value would. With nothing passed, every environment renders empty and the signing parser reads that as OFF - the byte-identical unsigned default. The per-repo flip is `RELEASE_COMMIT_SIGNING: 1` plus the key and identity; the first signed release also self-checks (the verification gate refuses the run when GitHub does not verify the commit), and `git -c gpg.format=ssh -c gpg.ssh.allowedSignersFile=<file> verify-commit <sha>` is the local cross-check. Tag signing is deliberately out of scope (the release tag executor stays unsigned; that is an adjacent decision of its own), as are branch-protection changes: signature enforcement on the base branch is a separate owner decision on top of this capability.

## Develop

Requirements: node >= 20, python 3 (stdlib only), git 2.38 or later (the release-branch suite's `git merge-tree --write-tree` cross-check), ssh-keygen (OpenSSH >= 8.0, on `PATH` - the signed-commit tests mint keys and sign/verify through it), and [gitleaks](https://github.com/gitleaks/gitleaks) on `PATH` for the hooks (`brew install gitleaks`).

```sh
npm ci               # installs the pinned dev dependencies (yaml, @stryker-mutator/core) and the git hooks
npm test             # node --test over tests/
npm run test:hooks   # hook and secret-scan tests (needs gitleaks)
npm run mutation     # the local StrykerJS mutation report (advisory; ~23 min at concurrency 3; needs node >= 22.18 - the StrykerJS dependency tree's engines floor)
npm run lint         # node --check over every .mjs file
npm run check:license
npm run check:workflows
```

`npm ci` runs the `prepare` script, which sets `core.hooksPath=githooks` (skipped under `CI=true` and in a packed copy without `.git`).

Tests come first: write the failing test, capture the failure, then implement. See [CONTRIBUTING.md](CONTRIBUTING.md).

## The gates

Every pull request runs these checks (check names as emitted):

| Check | What it enforces |
|---|---|
| `pr-title` | conventional-commit PR title (`ci/validate_pr_title.py`) |
| `lint` | `node --check` on every `.mjs` |
| `test` | `npm test` |
| `license-check` | `LICENSE` contains the Apache License text, `NOTICE` exists, `package.json` license is exactly `Apache-2.0` |
| `workflow-policy` | `npm run check:workflows` (with `RELEASE_BOT_LOGIN` passed from the repository variable) and the policy tests (below) |
| `version-immutability` | the `package.json` version is edited only by release automation (the release bot, named by `vars.RELEASE_BOT_LOGIN`, is exempt; unset means no one is exempt; the `workflow-policy` job validates that variable, see [`RELEASE_BOT_LOGIN`](#release_bot_login)) |
| `actionlint` | actionlint over every workflow; always reports, no path filter |
| `gitleaks secret scan` | baselined full-history gitleaks scan plus the hook tests |
| `analyze (javascript-typescript)`, `analyze (actions)` | CodeQL |

Also on every pull request, advisory (never a gate): the `mutation-report` check - the StrykerJS mutation score and surviving-mutant table (see [The mutation report](#the-mutation-report)).

### What the workflow policy enforces

`scripts/workflow-policy.mjs` checks every `.yml`/`.yaml` file in `.github/workflows/` (the extension matches in any case, so `CI.YML` counts) and every action file: any file named `action.yml` or `action.yaml` (`ACTION_FILE_NAMES`; the name matches in any case) directly in the repository root (reported under its bare name) and found recursively under `actions/` and under `.github/` (the `ACTION_SEARCH_ROOTS` constant; so `.github/actions/**` and anything below a subdirectory of `.github/workflows/` too). Only composite actions may live there: an action whose `runs.using` is not `composite` (compared in any case, so `Composite` and `COMPOSITE` get the full step rules) is a `non-composite-local-action` violation naming the file and the value, because node and docker action code is not scanned; a missing or non-string `runs.using` makes the policy throw, naming the file. A file directly in `.github/workflows/` is always a workflow, whatever its name, so it gets the workflow rules. One named `action.yml`/`action.yaml` (any case) there is also an action, because `uses: ./.github/workflows` would run it as one: when it has a top-level `runs` key it is additionally scanned through the action rules (the step rules and the non-composite rejection, reported under its `.github/workflows/<name>` path, so a bad step is reported once as a workflow finding under its bare name and once as an action finding), and when it has no `runs` key it stays a plain workflow and nothing throws. A hybrid needs a `jobs` mapping (without one the policy throws, as for any workflow) and a `runs` mapping with a string `using` (otherwise it throws, as for any action). Anywhere else an action-named file with no `runs` mapping makes the policy throw. The policy does not case-fold directory names. For the action scan an absent `actions/` or `.github/` is fine (it contributes nothing), but a missing `.github/workflows` directory still throws, naming the path. Inside those two roots no directory is skipped (a composite action under `actions/node_modules/x/action.yml` or `.github/actions/node_modules/x/action.yml` is listed and checked; the repository-wide inline-allow-marker scan below still skips `.git` and `node_modules`), and any symbolic link there, a file, a directory or a root itself (dangling or not), and a root-level symbolic link named `action.yml`/`action.yaml` (any case), is a `symlink-in-action-roots` violation reported under its relative path: a link is never followed and never silently skipped. An action file that cannot be parsed makes the policy throw, naming the file. A violation fails `npm run check:workflows` and the `workflow-policy` job.

Workflows and composite actions, the repository root's one included (step rules):

- every `uses:` is pinned to a full 40-hex commit SHA (docker images to a `sha256` digest) and a SHA pin carries a trailing `# vX.Y.Z` comment on the same line as `uses:`; a local `./` reference needs no pin, but it must resolve (after `path.posix.normalize`, without the leading `./`) to a path inside `actions/` or `.github/`, the only directories scanned for actions (the root action file is scanned too, but `uses: ./` is still rejected) (rule `local-action-outside-scan`, at step or job level, in a workflow or a composite action): `uses: ./`, `./tools/x`, `./ci/foo` and `./actions/../tools/x` are violations, `./actions/x`, `./.github/actions/x` and `./.github/workflows/x.yml` are fine. A local reference containing a backslash (a Windows path separator: `./actions/..\x`, `./actions\x`) is also rule `local-action-outside-scan`, because references are resolved as POSIX paths and a backslash can hide a path outside the scanned roots. A local reference that resolves exactly to `.github/workflows` (`./.github/workflows`, `./.github/workflows/`, `./.github/workflows/.`, `./actions/../.github/workflows`) is rule `local-action-in-workflows`: it would run `.github/workflows/action.yml` as an action, which is not allowed; reusable-workflow references to a file (`./.github/workflows/x.yml`) stay allowed,
- every `run:` step sets `shell: bash` explicitly,
- no attacker-controllable expression (`github.event.*`, `github.head_ref`, `github.ref_name`, `github.ref`, `github.actor`, `github.triggering_actor`, `inputs.*`, the bare `github` object, any bracket form) and no value copied through `env.*`, `steps.*.outputs.*` or `needs.*.outputs.*` inside a `run:` script or a `with.script` input (`${{ }}` is expanded into the script text, so a copied value is the same injection); pass it through the step's own `env:` and read it as `"$VAR"`. `matrix.*`, `steps.*.outcome` and `needs.*.result` are not flagged,
- every `actions/checkout` sets `persist-credentials: false`,
- every `curl` in a script passes `--proto '=https'` and `--tlsv1.2` (or `1.3`).

Workflows only (job rules):

- a workflow has no top-level `runs` key (rule `runs-in-workflow`: a workflow is not an action; the key belongs to `action.yml`),
- permissions are declared (top level or on every job), nothing at the top level grants a write scope, and no job uses `write-all`,
- `runs-on` is a literal GitHub-hosted label (`ubuntu-*`, `windows-*`, `macos-*`, `ubuntu-slim`); no self-hosted or custom label. A `${{ matrix.x }}` runner is resolved against the literal values in `strategy.matrix` (the list and `include`); an unresolvable one is rejected,
- every `container` and `services.*.image` is pinned by an `@sha256:<64 hex>` digest,
- no job passes `secrets: inherit`,
- these privileged-context triggers are denied by default (rule `privileged-trigger`, one violation per trigger in this order, matched case-insensitively, with surrounding whitespace trimmed, in the string, list and mapping forms of `on`): `pull_request_target`, `workflow_run`, `issue_comment`, `issues`, `discussion`, `discussion_comment`, `pull_request_review`, `pull_request_review_comment`, `repository_dispatch`, `gollum`, `fork`, `watch`. The criterion: an event is denied when (P) it runs in the base repository's context, with its secrets and a write-capable token (for most denied events that context is the default branch; for `pull_request_target` it is the pull request's base branch, not strictly the default branch), AND (Q) it can be caused by, or carries free text from, an outside actor (anyone who is not a repository collaborator: a fork contributor, an issue or comment author, any GitHub user, a wiki editor). P and Q both hold for `pull_request_target`, `workflow_run`, `issue_comment`, `issues`, `discussion`, `discussion_comment`, `gollum`, `fork` and `watch`. Three are denied defensively, that is, although the criterion is not strictly met as defined (review events: P not met as defined; `repository_dispatch`: Q not met): `pull_request_review` and `pull_request_review_comment` (same-repository runs get secrets and a write-capable token but run on the pull request merge ref, `refs/pull/<n>/merge`, the same context as `pull_request`, so P is not met as defined; any GitHub user can author the review text), and `repository_dispatch` (P holds; Q fails because sending it needs write access, but its `client_payload` is free text). Use `pull_request` (no secrets, read-only token for forks) instead. Deliberately not denied (the list is not exhaustive: `public`, `deployment` and `project`, among others, are not denied either):
  - `pull_request`: P fails (fork-safe, no secrets and a read-only token),
  - Q fails (no outside actor can cause the event or supply its text), because it needs a collaborator or an app: `push`, `create`, `delete`, `release`, `workflow_dispatch`; `label` and `milestone` (the triage role is required); `check_run`, `check_suite`, `status`, `deployment_status`, `registry_package`; or because no outside actor can cause it at all: `schedule`, `workflow_call`, `merge_group`.

  Only a workflow file base name in `PRIVILEGED_TRIGGER_ALLOWLIST` (`scripts/workflow-policy.mjs`) may use one; that list is empty today, and adding an entry is an owner-approved, reviewed change, like the gitleaks baseline. `checkWorkflow(file, text, { privilegedAllowlist })` accepts an allowlist for the module's own tests and for programs that embed the module; it defaults to the empty `PRIVILEGED_TRIGGER_ALLOWLIST`, and `scripts/check-workflows.mjs` never passes it, so the CLI cannot be given an allowlist (not by argument, not by environment),
- a workflow whose `on` cannot be read makes the policy throw an error that names the file (`npm run check:workflows` exits non-zero with that error; it is not a listed violation): `on` missing, null, a number or a boolean; an empty or whitespace-only string; `[]` or `{}`; a list holding any entry that is not a non-empty string (number, boolean, null, mapping, nested list, empty or whitespace-only string); a mapping that resolves to no trigger name after its merge keys are expanded; a mapping with a blank key; or a `<<` merge key whose value is not a mapping or a list of mappings,
- no YAML merge key (`<<`) in `on` (rule `on-merge-key`): a merge can hide triggers behind an alias, so spell the triggers out. The triggers a merge contributes (`<<: *base` or `<<: [*a, *b]`) are still evaluated by the privileged-trigger rules, so a hidden `pull_request_target` is reported as well. A merge key elsewhere in a workflow (for example in a job's `env`) is not affected,
- even an allowlisted workflow with a privileged trigger (rule `privileged-trigger-checkout`) does not check out the PR head (ref or repository), does not take a checkout `ref`/`repository` from an `env`/`steps`/`needs` value (it cannot be proven not to be PR-controlled), and does not run `gh pr checkout` or `git fetch`/`checkout`/`switch`/`pull`/`merge` of a PR ref in a `run:` body,
- `actionlint.yml` has no `paths`/`paths-ignore` filter on any trigger.

Repository files:

- the workflow files `ci.yml`, `actionlint.yml`, `security.yml`, `codeql.yml` exist (the keys of `REQUIRED_WORKFLOW_CHECKS`; a missing one is a `required-workflow` violation),
- each of those workflows emits the status checks the branch ruleset requires (rule `required-job`, one violation per missing check; `REQUIRED_WORKFLOW_CHECKS` in `scripts/workflow-policy.mjs`): `ci.yml` emits `pr-title`, `lint`, `test`, `license-check`, `workflow-policy` and `version-immutability`; `actionlint.yml` emits `actionlint`; `security.yml` emits `gitleaks secret scan`; `codeql.yml` emits `analyze (javascript-typescript)` and `analyze (actions)`. A job emits its `name:` when it has one, otherwise its job id; a name containing `${{ matrix.<key> }}` is expanded over the literal values of that matrix key (the list and `include`), one check per value; whatever cannot be known from the file emits nothing, so it never satisfies a requirement (fail closed): a name that cannot be fully resolved (another expression, several matrix keys, a matrix without readable values, a non-string name), a matrix-named job whose `strategy.matrix` has an `exclude` key (matched in any case, `Exclude` and `EXCLUDE` too; which combinations remain is not resolved, so a CodeQL language excluded this way makes both required `analyze (...)` checks reported as missing), a job with `uses:` (a reusable-workflow caller: its checks are named after the caller and the called job), and a matrix job whose name has no matrix reference (a literal `name:`) or that has no name at all (GitHub appends the matrix values, `<name> (<values>)` or `<id> (<values>)`, so the bare name or id is never the check; a job with `strategy:` but no `matrix` is not a matrix job and still emits its name or id). So renaming a job id while keeping `name:` is fine, a different `name:` is a violation, and dropping a language from the CodeQL matrix is a violation naming its `analyze (...)` check. A job in another workflow file never stands in. A missing workflow file yields only the `required-workflow` violation. Matching is by name only: a job-level `if:` can still skip a job that emits a required name (`version-immutability` in `ci.yml` uses one on purpose, to exempt the release bot), and `continue-on-error` on a job can let it fail without failing the check; both are reviewed by hand, not machine-checked,
- every file in the `GOVERNANCE_FILES` list (README, LICENSE, NOTICE, SECURITY, CONTRIBUTING, CHANGELOG, `.editorconfig`, `.gitignore`, the gitleaks config and baseline, CODEOWNERS, dependabot config, PR and issue templates, the hooks and the security kit) exists and is non-empty,
- `dependabot.yml` covers `github-actions` and `npm` for `/` and every update entry sets a `cooldown`,
- `CODEOWNERS` is checked in three ways (rules `codeowners-default`, `codeowners-critical-path`, `codeowners-unsupported-pattern`):
  - **Pins.** It has a `*` rule with an owner and explicit owned lines for the directories `.github`, `infra` and `actions` (`CODEOWNERS_CRITICAL_PATHS`; accepted as `dir`, `/dir`, `dir/` or `dir/**`), for the gate itself, `scripts/workflow-policy.mjs` and `scripts/check-workflows.mjs`, and for the gitleaks baseline, `.gitleaks-baseline.json` (all three in `CODEOWNERS_CRITICAL_FILES`; accepted only as the exact path, with or without the leading `/`, so `/scripts/workflow-policy.mjs/` and `/scripts/check-workflows.mjs/**` do not count). A missing pin is a `codeowners-critical-path` violation.
  - **Ownership simulation.** The policy runs a simulation that follows GitHub's documented CODEOWNERS syntax (gitignore-style, case-sensitive). The matcher follows GitHub's documentation and has not been verified against GitHub itself. It computes the effective owner of each concrete path in `CODEOWNERS_SIMULATED_PATHS`: the two gate scripts, `.gitleaks-baseline.json`, `.github/CODEOWNERS`, every required workflow as `.github/workflows/<name>` (derived from the keys of `REQUIRED_WORKFLOW_CHECKS`), `package.json`, `package-lock.json`, and one probe path under each critical directory (`.github/probe`, `actions/probe/action.yml`, `infra/probe`; the probe segment is `CODEOWNERS_CRITICAL_PROBE`). The supported syntax: a pattern with no slash other than a trailing one (`ci.yml`, `workflows`, `workflows/`, `*.mjs`) matches at any depth; a slash at the start or in the middle anchors it to the repository root (a leading `/` is only the anchor); a trailing `/` means a directory (everything inside it, never a file of that name); `*` matches any run of characters except `/` and `?` one character except `/`; `**` as a whole segment matches zero or more directories (leading `**/`, inner `/**/`) and, last, everything inside; `**` inside a name behaves like `*`. A pattern matches a path itself, or an ancestor directory of it when its last segment has no glob character (so `/scripts`, `scripts/` and `workflows` own everything below) or it ends with `/` or `/**`; a pattern whose last segment is a glob (`/docs/*`, `*.mjs`) matches only paths themselves, so `/docs/*` owns direct children only and `/*` only top-level entries. The last matching rule wins. For every simulated path the last matching rule must carry a valid owner, and no ownerless rule (no owner token, or an invalid one) may match the path after its pin, even when a later owned line re-owns it. The pin of a path is the last owned rule that matches it and is an explicit spelling for it (its exact path, or, below a critical directory, one of that directory's accepted spellings); for a path with none, such as `package.json`, it is the last owned rule that matches it. An ownerless rule before the pin is harmless. Each offending line is one `codeowners-critical-path` violation naming the line and the paths it affects: an ownerless `*`, `**`, `/**`, `*.mjs`, `/scripts/`, `workflows`, `ci.yml`, `/.github/workflows/` or `/.github/workflows/**` line below the pins fails, an ownerless `/in`, `/act` or `/scripts/workflow-policy.m` (name prefixes that are not path ancestors) does not, and an owned line such as `*.md @owner` is fine. A path no owned rule matches is not reported separately (the missing `*` default is).
  - **Unsupported syntax fails loudly.** GitHub does not support `[ ]` character classes, a leading `!` negation or backslash escapes other than a leading `\#`, and the simulation cannot evaluate them, so a rule whose pattern contains `[`, starts with `!`, contains a backslash (other than the leading `\#`) or has no path segment (`/`) is a `codeowners-unsupported-pattern` violation naming the line, whatever its owners. For the ownership simulation such a rule matches nothing, but the violation keeps the gate failing: an unsupported rule is never silently passed.

  Owners are checked for presence and syntax only: a later owned line naming a different owner is accepted, and whether an owner exists is not verified. Blank and comment lines are not rules,
- `RELEASE_BOT_LOGIN`, when a value is supplied, is a GitHub App bot login (rule `release-bot-login`, see below),
- gitleaks hygiene: no root `.gitleaksignore`, no inline gitleaks allow marker in any file, `.gitleaks-baseline.json` is exactly `[]` (growing it is an owner-approved change), `.gitleaks.toml` has `[extend]` with `useDefault = true`.

### The CLI and `RELEASE_BOT_LOGIN`

`node scripts/check-workflows.mjs [repo-root]` (`npm run check:workflows`) runs `checkRepository(root, { releaseBotLogin })`. The root defaults to the repository containing the script. The environment variable `RELEASE_BOT_LOGIN` is the one input: it is passed as `releaseBotLogin` and validated (nothing else reads the environment, and the privileged-trigger allowlist cannot be set from the CLI). Exit codes:

- `0`: the policy holds (`workflow policy: OK (<root>)` on stdout),
- `1`: one or more violations, one `  - <file>: [<rule>] <message>` line each on stderr after a `workflow policy FAILED with N violation(s):` header,
- an uncaught error (also a non-zero exit, 1 from node, but without the `FAILED` header or violation lines): the policy could not read an input and threw, for example a missing workflows directory, invalid YAML or an unreadable `on`; the error names the file.

<a id="release_bot_login"></a>`RELEASE_BOT_LOGIN` is the repository variable (Settings, Secrets and variables, Actions, Variables) that names the release bot. The `version-immutability` job in `ci.yml` is skipped for pull requests whose author login equals it, because the release pipeline owns the `package.json` version. A human login there would exempt that human from the gate, so the value is validated:

- unset or empty: valid, and the exemption matches nobody (GitHub expands an unset variable to an empty string, so the gate is fail-closed: `version-immutability` runs on every pull request),
- otherwise it must be a GitHub App bot login, `<slug>[bot]` (for example `my-app[bot]`, `github-actions[bot]`), where the slug is letters, digits and single hyphens and starts and ends with a letter or digit. Anything else (a human login such as `matthew-dresden`, whitespace, `*`, `[bot]` alone, `foo[bot]x`, several lines) is a `release-bot-login` violation with file `RELEASE_BOT_LOGIN`; the value is echoed JSON-quoted.

The `workflow-policy` job in `ci.yml` hands the variable to the `npm run check:workflows` step through that step's own `env:` (`RELEASE_BOT_LOGIN: ${{ vars.RELEASE_BOT_LOGIN }}`, never interpolated into a script), and a test pins that wiring. Callers of `checkRepository` pass `{ releaseBotLogin }` themselves; leaving it `undefined` means there is nothing to validate. `checkReleaseBotLogin(value)` is exported for the same purpose.

Not enforced by the policy (convention, reviewed by hand): `set -euo pipefail` in multi-line scripts, `permissions: {}` as the specific top-level value, least privilege of each job's scopes beyond "no `write-all`", free GitHub features only. See [CONTRIBUTING.md](CONTRIBUTING.md).

The only dependencies are the pinned dev dependencies `yaml` (used by the policy checks to parse workflows reliably) and `@stryker-mutator/core` (the mutation report, [The mutation report](#the-mutation-report)); the kit has no runtime dependencies.

## Security

See [SECURITY.md](SECURITY.md) and [scripts/security/README.md](scripts/security/README.md). No secrets in this repository, ever; credentials come from AWS SSM at runtime.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
