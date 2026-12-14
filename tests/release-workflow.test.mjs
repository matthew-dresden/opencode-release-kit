// The release workflow's own shape (.github/workflows/release.yml): the
// App-bot release flow as a reusable workflow - the caller pins it by SHA
// and restates that pin as the required kit-ref input, so the workflow
// checks out the kit at exactly the SHA the caller invoked (the job.workflow_*
// self-identity context properties would remove the duplication, but
// actionlint - the estate's required check - does not know them yet, and
// suppressing its findings is never an option). The workflow holds no
// secrets beyond the caller-passed App credentials, decides skip-or-run
// through the tested release-commit module, tags through tag-release.mjs
// --execute, and publishes the release with generated notes. The full
// workflow policy must pass over the file, and the load-bearing wiring
// (pins, env-only interpolation, skip gates, secret surface) is asserted
// explicitly so a regression cannot pass silently.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseDocument } from "yaml";

import { REQUIRED_WORKFLOW_CHECKS, checkWorkflow } from "../scripts/workflow-policy.mjs";
import { REPO_ROOT } from "./helpers/fixtures.mjs";

const WORKFLOW_PATH = ".github/workflows/release.yml";
const text = readFileSync(path.join(REPO_ROOT, WORKFLOW_PATH), "utf8");
const document = parseDocument(text);
const workflow = document.toJS();

// The estate's pins, read from the repository's own files rather than
// duplicated as literals here: the checkout and setup-node pins must match
// ci.yml's (one estate, one pin per action), and the App-token action must
// be actions/create-github-app-token pinned 40-hex at v3.4.0. A floating tag
// or a pin drift between the workflows fails these tests.
const CI_TEXT = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
const pinOf = (source, action) => {
  const match = new RegExp(`${action}@([0-9a-f]{40})`).exec(source);
  assert.ok(match, `${action} pin not found in the source workflow`);
  return match[1];
};
const CHECKOUT_PIN = pinOf(CI_TEXT, "actions/checkout"); // v7.0.1 in ci.yml
const SETUP_NODE_PIN = pinOf(CI_TEXT, "actions/setup-node"); // v7.2.0 in ci.yml
const APP_TOKEN_ACTION = "actions/create-github-app-token";

describe("the release workflow (the reusable App-bot release flow)", () => {
  it("passes the full workflow policy with zero violations", () => {
    assert.deepEqual(checkWorkflow(WORKFLOW_PATH, text), []);
  });

  it("is called through workflow_call with the declared inputs, secrets and outputs", () => {
    const call = workflow.on?.workflow_call;
    assert.ok(call, "workflow_call trigger missing");
    assert.equal(call.inputs?.["kit-ref"]?.required, true, "input kit-ref (the caller's own pin, restated)");
    for (const input of ["tag-prefix", "branch-prefix", "base-branch", "node-version"]) {
      assert.equal(call.inputs?.[input]?.type, "string", `input ${input}`);
    }
    for (const secret of ["app-id", "app-private-key"]) {
      assert.equal(call.secrets?.[secret]?.required, true, `secret ${secret}`);
    }
    assert.ok(call.outputs?.tag, "the tag output lets callers gate their publish jobs");
    assert.ok(call.outputs?.["release-url"], "the release-url output");
  });

  it("holds no secrets of its own: only the caller-passed App credentials", () => {
    const declared = Object.keys(workflow.on.workflow_call.secrets ?? {});
    assert.deepEqual(declared.sort(), ["app-id", "app-private-key"]);
    const textSecrets = [...text.matchAll(/secrets\.[A-Za-z_-]+/g)].map((match) => match[0]);
    for (const found of textSecrets) {
      assert.match(found, /^secrets\.(app-id|app-private-key)$/, `undeclared secret used: ${found}`);
    }
  });

  it("declares permissions: {} at the top and only read job scopes (all writes ride the App token)", () => {
    assert.deepEqual(workflow.permissions, {});
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      assert.deepEqual(job.permissions, { contents: "read" }, `job ${jobId}`);
    }
  });

  it("runs both jobs on push only (a workflow_dispatch publish run skips the release arms)", () => {
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      assert.match(String(job.if ?? ""), /github\.event_name == 'push'/, `job ${jobId} must self-skip off the push event`);
    }
  });

  it("checks out the kit itself at the caller-pinned sha (never the caller's tree)", () => {
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      const checkout = job.steps.find((step) => String(step.uses ?? "").startsWith("actions/checkout@"));
      assert.ok(checkout, `job ${jobId} has no checkout`);
      assert.equal(checkout.with.repository, "matthew-dresden/opencode-release-kit", `job ${jobId}`);
      assert.equal(checkout.with.ref, "${{ inputs.kit-ref }}", `job ${jobId}: the scripts ride the caller's restated pin`);
      assert.equal(checkout.with["persist-credentials"], false);
      assert.ok(checkout.uses.includes(CHECKOUT_PIN), `job ${jobId}: the checkout pin is not the estate pin`);
    }
  });

  it("SHA-pins every action with the estate's pins", () => {
    const pins = [];
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      job.steps.forEach((step, index) => {
        if (typeof step.uses !== "string" || step.uses.startsWith("./")) return;
        const comment = document.getIn(["jobs", jobId, "steps", index, "uses"], true)?.comment ?? "";
        pins.push({ uses: step.uses, comment });
      });
    }
    for (const pin of pins) {
      assert.match(pin.uses, /@[0-9a-f]{40}$/, `unpinned: ${pin.uses}`);
      assert.match(pin.comment, /^\s*v\d/, `pin without a "# vX.Y.Z" version comment on the uses line: ${pin.uses}`);
    }
    assert.ok(pins.some((pin) => pin.uses.startsWith(`actions/checkout@${CHECKOUT_PIN}`)), "checkout pin matches ci.yml's");
    assert.ok(pins.some((pin) => pin.uses.startsWith(`actions/setup-node@${SETUP_NODE_PIN}`)), "setup-node pin matches ci.yml's");
    const appTokenPin = pins.find((pin) => pin.uses.startsWith(`${APP_TOKEN_ACTION}@`));
    assert.ok(appTokenPin, "create-github-app-token pin");
    assert.match(appTokenPin.uses, new RegExp(`${APP_TOKEN_ACTION}@[0-9a-f]{40}$`), "the App-token action is pinned 40-hex");
    assert.equal(appTokenPin.comment.trim(), "v3.4.0", "the App-token action's version comment is v3.4.0");
  });

  it("mints the App token with least privilege (contents write; pull-requests write only on the PR arm)", () => {
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      const mint = job.steps.find((step) => String(step.uses ?? "").startsWith("actions/create-github-app-token@"));
      assert.ok(mint, `job ${jobId} has no App-token step`);
      assert.equal(mint.with["app-id"], "${{ secrets.app-id }}", `job ${jobId}`);
      assert.equal(mint.with["private-key"], "${{ secrets.app-private-key }}", `job ${jobId}`);
      assert.ok(["write", undefined].includes(mint.with["permission-contents"]) === false || mint.with["permission-contents"] === "write", `job ${jobId}: contents permission must be declared`);
    }
    const prJob = workflow.jobs["release-pr"];
    const prMint = prJob.steps.find((step) => String(step.uses ?? "").startsWith("actions/create-github-app-token@"));
    assert.equal(prMint.with["permission-pull-requests"], "write");
    const tagJob = workflow.jobs["tag-release"];
    const tagMint = tagJob.steps.find((step) => String(step.uses ?? "").startsWith("actions/create-github-app-token@"));
    assert.equal(tagMint.with["permission-pull-requests"], undefined, "the tag arm never opens a pull request");
  });

  it("decides skip-or-run through the release-commit module's step outputs (never a YAML title regex)", () => {
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      const plan = job.steps.find((step) => typeof step.run === "string" && step.run.includes("release-commit.mjs"));
      assert.ok(plan, `job ${jobId} has no plan step`);
      assert.match(plan.run, /--title "\$COMMIT_TITLE"/, `job ${jobId}: the title travels through env`);
      assert.match(plan.run, /--output "\$\{GITHUB_OUTPUT\}"/, `job ${jobId}: the plan lands in GITHUB_OUTPUT`);
      assert.equal(plan.env.COMMIT_TITLE, "${{ github.event.head_commit.message }}", `job ${jobId}: the commit title arrives via the step's env`);
      const gated = job.steps.filter((step) => typeof step.if === "string" && step.if.includes("steps.plan.outputs.is-release"));
      assert.ok(gated.length >= 2, `job ${jobId}: the token mint and the action step must be gated on the plan`);
    }
  });

  it("never interpolates an event expression into a run script (env only)", () => {
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps) {
        if (typeof step.run !== "string") continue;
        assert.ok(!step.run.includes("${{"), `job ${jobId} step interpolates into its script: ${step.name ?? ""}`);
      }
    }
  });

  it("the tag arm tags through tag-release.mjs --execute at the pushed commit", () => {
    const tagStep = workflow.jobs["tag-release"].steps.find((step) => typeof step.run === "string" && step.run.includes("tag-release.mjs"));
    assert.ok(tagStep, "no tag step");
    assert.match(tagStep.run, /--execute/);
    assert.match(tagStep.run, /--sha "\$RELEASE_SHA"/);
    assert.equal(tagStep.env.RELEASE_SHA, "${{ github.sha }}", "the tag points at exactly the pushed (squash merge) commit");
  });

  it("the tag arm publishes the GitHub release from generated notes (release-notes.mjs -> github-release.mjs)", () => {
    const steps = workflow.jobs["tag-release"].steps;
    const notes = steps.find((step) => typeof step.run === "string" && step.run.includes("release-notes.mjs"));
    const release = steps.find((step) => typeof step.run === "string" && step.run.includes("github-release.mjs"));
    assert.ok(notes, "no notes step");
    assert.match(notes.run, /--since-tag "\$PREVIOUS_TAG"/);
    assert.match(release.run, /--notes-file/);
    const previous = steps.find((step) => typeof step.run === "string" && step.run.includes("previous-release-tag.mjs"));
    assert.ok(previous, "the previous tag is resolved by the tested module");
  });

  it("the PR arm opens the release PR through release-pr.mjs", () => {
    const prStep = workflow.jobs["release-pr"].steps.find((step) => typeof step.run === "string" && step.run.includes("release-pr.mjs"));
    assert.ok(prStep, "no release-pr step");
    assert.match(prStep.run, /--repo "\$RELEASE_REPO"/);
    assert.match(prStep.run, /--date "\$\(date -u \+%F\)"/, "the release date is supplied at the I/O edge (the modules never read a clock)");
  });

  it("is a consumable workflow, not a branch-protection required check", () => {
    assert.equal(Object.hasOwn(REQUIRED_WORKFLOW_CHECKS, "release.yml"), false);
  });
});
