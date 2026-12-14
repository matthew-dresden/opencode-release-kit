// The mutation report's shape: the kit's reusable mutation-report workflow
// (AzDO #2963 phase 1) plus the repo-local Stryker wiring, pinned by plain
// file assertions in the house style - no mocks, no dependencies. Each test
// reads the real committed files, so a score-failing threshold, a report
// path drift, an unpinned action, a widened permission surface, or a
// command/script drift between stryker.config.json and package.json fails
// here before any caller pins the broken shape.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const workflowPath = join(repoRoot, ".github", "workflows", "mutation-report.yml")
const workflow = readFileSync(workflowPath, "utf8")
const config = JSON.parse(readFileSync(join(repoRoot, "stryker.config.json"), "utf8"))
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))

const PINNED_ACTION_LINES = [
  /^      - uses: actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1$/m,
  /^      - uses: actions\/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7\.2\.0$/m,
  /^        uses: actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7\.0\.2$/m,
]

describe("the Mutation Report workflow (AzDO #2963 phase 1, advisory)", () => {
  it("rides both triggers: the kit's own pull requests and the workflow_call from plugin repos", () => {
    assert.match(workflow, /^on:\n  pull_request:\n  workflow_call:\n    inputs:\n      node-version:/m)
  })

  it("stays least-privilege: empty workflow-level permissions, job-level contents: read only", () => {
    assert.match(workflow, /^permissions: \{\}$/m)
    assert.match(workflow, /^jobs:\n  mutation-report:\n    timeout-minutes: 60\n    permissions:\n      contents: read$/m)
    assert.ok(!/write\b(?!s)/.test(workflow.split("steps:")[0].split("jobs:")[1] ?? ""), "no job requests a write scope")
  })

  it("pins every action to a full 40-hex sha with a version comment", () => {
    for (const pin of PINNED_ACTION_LINES) {
      assert.match(workflow, pin, `missing or drifted action pin: ${pin}`)
    }
  })

  it("checks out without persisting credentials", () => {
    assert.match(workflow, /^        with:\n          persist-credentials: false$/m)
  })

  it("runs Stryker with shell: bash and no event interpolation inside run scripts", () => {
    assert.match(workflow, /^        shell: bash\n        run: npx stryker run$/m)
    const runBlocks = [...workflow.matchAll(/run: \|(?:\n(?:          .*)|\n)?$|^        run: .+$/gm)].join("\n")
    assert.ok(!runBlocks.includes("${{"), "no context expression may be interpolated into a run script")
  })

  it("publishes the score and the surviving mutants to the job summary from the JSON report", () => {
    assert.match(workflow, /GITHUB_STEP_SUMMARY/)
    assert.match(workflow, /reports\/mutation\/mutation\.json/)
    assert.match(workflow, /Survived/)
    assert.match(workflow, /mutation score: \$\{score\.toFixed\(2\)\}%/)
  })

  it("uploads the reports directory and fails loud when the report is missing", () => {
    assert.match(workflow, /^          name: mutation-report$/m)
    assert.match(workflow, /^          path: reports\/mutation\/$/m)
    assert.match(workflow, /^          if-no-files-found: error$/m)
  })
})

describe("the repo-local Stryker wiring (the caller wiring requirements, self-applied)", () => {
  it("runs the command runner with a report-only threshold: break is null, never a score failure", () => {
    assert.equal(config.testRunner, "command")
    assert.equal(config.thresholds.break, null)
    assert.ok(config.thresholds.high > config.thresholds.low, "the high threshold must sit above low")
  })

  it("writes both reports under reports/mutation/ (the workflow uploads that directory)", () => {
    assert.equal(config.jsonReporter.fileName, "reports/mutation/mutation.json")
    assert.equal(config.htmlReporter.fileName, "reports/mutation/mutation.html")
    for (const reporter of ["html", "json"]) {
      assert.ok(config.reporters.includes(reporter), `the ${reporter} reporter must be active`)
    }
  })

  it("keeps the mutation command and the config in exact step: config delegates to npm run test:mutation", () => {
    assert.equal(config.commandRunner.command, "npm run test:mutation")
    assert.equal(pkg.scripts["test:mutation"], "node --test tests/check-license.test.mjs tests/codeowners-matcher.test.mjs tests/workflow-policy.test.mjs")
  })

  it("declares @stryker-mutator/core as a devDependency (the workflow installs with npm ci)", () => {
    assert.equal(pkg.devDependencies["@stryker-mutator/core"], "10.1.1")
  })

  it("mutates the pure-tested cores - the surface and its test command grow together", () => {
    assert.deepEqual(config.mutate, ["scripts/workflow-policy.mjs", "scripts/check-license.mjs"])
    const command = pkg.scripts["test:mutation"]
    for (const suite of ["check-license", "codeowners-matcher", "workflow-policy"]) {
      assert.ok(command.includes(suite), `the ${suite} suite must run per mutant: it exercises the mutated surface`)
    }
    for (const processSpawning of ["check-workflows-cli", "release-", "verdict-gate", "github-release", "infra-oidc", "ci-python", "workflow-policy-repo"]) {
      assert.ok(!command.includes(processSpawning), `${processSpawning} spawns processes per run - timeout mutants would price the run out of CI`)
    }
  })
})
