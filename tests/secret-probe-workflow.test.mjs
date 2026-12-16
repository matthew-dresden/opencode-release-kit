// The secret-probe workflow's own shape (.github/workflows/secret-probe.yml):
// the post-write secret probe as a reusable workflow. A caller (or the
// release arm's own wiring) invokes it right after a kit-driven secret
// write; the workflow receives the stored secret as a named workflow-call
// secret, binds it through the probe step's own env: (never interpolated
// into the script), and runs scripts/release/secret-probe.mjs probe - the
// shape assertions (char classes, length bounds, the always-on refusals)
// fail loud at write time, so a mis-stored secret never survives to release
// time. The value never appears in any log: the probe reports masked counts.
// The kit-ref contract is the release workflow's documented one: the caller
// pins this file by full 40-hex SHA and restates that pin as the kit-ref
// input, so the checked-out probe script matches the invoked workflow.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseDocument } from "yaml";

import { checkWorkflow } from "../scripts/workflow-policy.mjs";
import { REPO_ROOT } from "./helpers/fixtures.mjs";

const WORKFLOW_PATH = ".github/workflows/secret-probe.yml";
const text = readFileSync(path.join(REPO_ROOT, WORKFLOW_PATH), "utf8");
const document = parseDocument(text);
const workflow = document.toJS();

const CI_TEXT = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
const pinOf = (source, action) => {
  const match = new RegExp(`${action}@([0-9a-f]{40})`).exec(source);
  assert.ok(match, `${action} pin not found in the source workflow`);
  return match[1];
};
const CHECKOUT_PIN = pinOf(CI_TEXT, "actions/checkout"); // v7.0.1 in ci.yml
const SETUP_NODE_PIN = pinOf(CI_TEXT, "actions/setup-node"); // v7.2.0 in ci.yml

const probeStep = workflow.jobs?.["secret-probe"]?.steps?.find((step) => typeof step?.run === "string");

describe("the secret-probe workflow (the post-write probe as a reusable workflow)", () => {
  it("passes the full workflow policy with zero violations", () => {
    assert.deepEqual(checkWorkflow(WORKFLOW_PATH, text), []);
  });

  it("is called through workflow_call only, with the kit-ref contract inputs and the value secret", () => {
    assert.deepEqual(Object.keys(workflow.on ?? {}), ["workflow_call"]);
    const call = workflow.on.workflow_call;
    assert.equal(call.inputs?.["kit-ref"]?.required, true, "input kit-ref (the caller's own pin, restated)");
    assert.equal(call.inputs?.["secret-name"]?.required, true, "input secret-name (the label the probe reports)");
    assert.equal(call.inputs?.["min-length"]?.type, "string", "optional min-length");
    assert.equal(call.inputs?.require?.type, "string", "optional require (char classes)");
    assert.equal(call.secrets?.value?.required, true, "secret value (the stored secret under probe)");
    assert.deepEqual(Object.keys(call.secrets ?? {}), ["value"], "no other secret surface");
  });

  it("runs read-only: empty top-level permissions, contents read on the job, the estate's pins", () => {
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(workflow.jobs["secret-probe"].permissions, { contents: "read" });
    const steps = workflow.jobs["secret-probe"].steps;
    const checkout = steps.find((step) => typeof step?.uses === "string" && step.uses.startsWith("actions/checkout@"));
    const setupNode = steps.find((step) => typeof step?.uses === "string" && step.uses.startsWith("actions/setup-node@"));
    assert.ok(checkout, "the kit checkout step exists");
    assert.ok(setupNode, "the setup-node step exists");
    assert.ok(checkout.uses.startsWith(`actions/checkout@${CHECKOUT_PIN}`), "checkout carries the estate's 40-hex pin");
    assert.match(text, /actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+/, "the checkout pin line carries the version comment");
    assert.equal(checkout.with?.["persist-credentials"], false);
    assert.equal(checkout.with?.repository, "matthew-dresden/opencode-release-kit");
    assert.equal(checkout.with?.ref, "${{ inputs.kit-ref }}", "the kit is checked out at the caller-restated pin");
    assert.ok(setupNode.uses.startsWith(`actions/setup-node@${SETUP_NODE_PIN}`));
  });

  it("binds the value and the tuning inputs through the step env, never into the script", () => {
    assert.ok(probeStep, "the probe run step exists");
    const run = probeStep.run;
    assert.ok(!run.includes("${{"), "the run script must hold no expression: the pass-through rides env:");
    assert.equal(probeStep.env?.SECRET_PROBE_VALUE, "${{ secrets.value }}");
    assert.equal(probeStep.env?.SECRET_PROBE_NAME, "${{ inputs.secret-name }}");
    assert.equal(probeStep.env?.SECRET_PROBE_MIN_LENGTH, "${{ inputs.min-length }}");
    assert.equal(probeStep.env?.SECRET_PROBE_REQUIRE, "${{ inputs.require }}");
    assert.equal(probeStep.shell, "bash");
  });

  it("invokes the probe CLI's probe subcommand reading the value from the bound env", () => {
    const run = probeStep.run;
    assert.match(run, /node scripts\/release\/secret-probe\.mjs probe/);
    assert.match(run, /--env-var SECRET_PROBE_VALUE/);
    assert.match(run, /--name "\$SECRET_PROBE_NAME"/);
    assert.match(run, /set -euo pipefail/);
  });

  it("the probe step's env is the only place secrets.value appears", () => {
    const matches = [...text.matchAll(/secrets\.value/g)].map((match) => match.index);
    assert.ok(matches.length >= 1, "the secret is referenced at least once");
    for (const at of matches) {
      const lineStart = text.lastIndexOf("\n", at) + 1;
      const line = text.slice(lineStart, text.indexOf("\n", at));
      assert.match(line.trim(), /^SECRET_PROBE_VALUE:\s*\$\{\{ secrets\.value \}\}$/, `secrets.value outside the env binding: ${line.trim()}`);
    }
  });
});
