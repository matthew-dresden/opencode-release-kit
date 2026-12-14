// The mutation report's shape: the kit's reusable mutation-report workflow
// (AzDO #2963 phase 1) plus the repo-local Stryker wiring, pinned by parsed
// YAML and plain file assertions in the house style - no mocks, no stubs.
// Each test reads the real committed files, so an unpinned action, a widened
// permission surface, an event expression inside a run script, a
// score-failing threshold, a report-path drift, or a command/script drift
// between stryker.config.json and package.json fails here before any caller
// pins the broken shape. The summary logic itself is exercised by its own
// behavior suite (tests/mutation-summary.test.mjs); this file pins that the
// workflow DELEGATES to it rather than carrying inline logic.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"
import { REQUIRED_WORKFLOW_CHECKS } from "../scripts/workflow-policy.mjs"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const workflowPath = join(repoRoot, ".github", "workflows", "mutation-report.yml")
const workflowText = readFileSync(workflowPath, "utf8")
const workflow = parse(workflowText)
const config = JSON.parse(readFileSync(join(repoRoot, "stryker.config.json"), "utf8"))
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))

const CHECKOUT_SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1"
const SETUP_NODE_SHA = "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce"
const UPLOAD_ARTIFACT_SHA = "cf430e030ddbb5b0abf93d22962f4752f3646cd9"

const job = workflow.jobs["mutation-report"]
const steps = job.steps

describe("the Mutation Report workflow (AzDO #2963 phase 1, advisory)", () => {
  it("is workflow_call-only: the kit's own pull requests ride the ci.yml caller, never a second trigger", () => {
    assert.deepEqual(Object.keys(workflow.on ?? workflow[true] ?? {}), ["workflow_call"], "the reusable file carries exactly one trigger")
    assert.equal(workflow.on.workflow_call.inputs["kit-ref"].required, true, "the kit-ref input is required: the summary script belongs to this repository")
    assert.equal(workflow.on.workflow_call.inputs["node-version"].default, "22")
    const ci = parse(readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8"))
    assert.ok(ci.jobs["mutation-report"], "kit's own pull requests run the report through the ci.yml caller")
    assert.equal(ci.jobs["mutation-report"].with["kit-ref"], "${{ github.event.pull_request.head.sha }}", "the kit's own caller passes its PR head - the same commit that carries the workflow and the script")
  })

  it("stays least-privilege: empty workflow-level permissions, and every job grants contents: read exactly", () => {
    assert.deepEqual(workflow.permissions, {})
    for (const [jobId, jobNode] of Object.entries(workflow.jobs)) {
      assert.deepEqual(jobNode.permissions, { contents: "read" }, `job ${jobId} must grant exactly contents: read`)
    }
  })

  it("is not a branch-protection required check: the advisory contract is pinned against the policy constants", () => {
    assert.equal(Object.hasOwn(REQUIRED_WORKFLOW_CHECKS, "mutation-report.yml"), false, "the report must never join the required-checks map (phase 2 is a later, per-repo owner decision)")
  })

  it("pins every action to the ratified full 40-hex shas", () => {
    const uses = steps.map((step) => step.uses).filter(Boolean)
    assert.ok(uses.includes(`actions/checkout@${CHECKOUT_SHA}`), "checkout must ride the ratified pin")
    assert.ok(uses.includes(`actions/setup-node@${SETUP_NODE_SHA}`), "setup-node must ride the ratified pin")
    assert.ok(uses.includes(`actions/upload-artifact@${UPLOAD_ARTIFACT_SHA}`), "upload-artifact must ride the ratified pin")
    const usesLines = workflowText.split("\n").filter((line) => line.includes("uses: actions/"))
    for (const line of usesLines) {
      assert.match(line, /@([0-9a-f]{40}) # v\d/, `every action pin needs its version comment: ${line.trim()}`)
    }
  })

  it("checks out both trees without persisting credentials, and the kit tree at the caller-declared kit-ref", () => {
    const checkouts = steps.filter((step) => (step.uses || "").startsWith("actions/checkout@"))
    assert.equal(checkouts.length, 2, "the caller tree and the kit tree are two distinct checkouts")
    for (const checkout of checkouts) {
      assert.equal(checkout.with["persist-credentials"], false)
    }
    const kitCheckout = checkouts.find((step) => step.with.path === "kit")
    assert.ok(kitCheckout, "the kit checkout must land in the kit/ path the summary step reads from")
    assert.equal(kitCheckout.with.repository, "matthew-dresden/opencode-release-kit")
    assert.equal(kitCheckout.with.ref, "${{ inputs.kit-ref }}", "the kit tree must be the exact commit the caller pinned")
  })

  it("carries no event interpolation inside any run script (parsed steps, not regex guesses)", () => {
    for (const step of steps) {
      if (typeof step.run === "string") {
        assert.ok(!step.run.includes("${{"), `step "${step.name}" interpolates a context expression into its script: pass it through env instead`)
      }
    }
  })

  it("installs with the lifecycle scripts disabled (supply-chain hardening is pinned, not conventional)", () => {
    assert.ok(steps.some((step) => step.run === "npm ci --ignore-scripts"), "the install step must run npm ci --ignore-scripts verbatim")
  })

  it("runs the mutation script single-sourced through package.json and delegates the summary to the tested module", () => {
    assert.ok(steps.some((step) => step.run === "npm run mutation"), "the run step must invoke the package script - a bare npx would silently fetch @latest on a mis-wired caller")
    assert.equal(pkg.scripts["mutation"], "stryker run", "the package script the workflow invokes must exist and resolve the locally installed stryker")
    const summary = steps.find((step) => (step.run || "").includes("mutation-summary.mjs"))
    assert.ok(summary, "the summary step must invoke the kit's tested module")
    assert.equal(summary.run, "node kit/scripts/mutation/mutation-summary.mjs reports/mutation/mutation.json", "the summary step must be exactly the module invocation over the JSON report path")
    assert.equal(summary.shell, "bash")
  })

  it("uploads the reports directory and fails loud when the report is missing", () => {
    const upload = steps.find((step) => (step.uses || "").startsWith("actions/upload-artifact@"))
    assert.ok(upload, "the artifact upload step must exist")
    assert.equal(upload.with.name, "mutation-report")
    assert.equal(upload.with.path, "reports/mutation/")
    assert.equal(upload.with["if-no-files-found"], "error")
    assert.equal(upload.with.overwrite, true)
  })

  it("applies the documented node default on every trigger: inputs are empty outside workflow_call", () => {
    const setupNode = steps.find((step) => (step.uses || "").startsWith("actions/setup-node@"))
    assert.equal(setupNode.with["node-version"], "${{ inputs.node-version || '22' }}", "a bare inputs reference drifts onto the runner's default node on other triggers")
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
