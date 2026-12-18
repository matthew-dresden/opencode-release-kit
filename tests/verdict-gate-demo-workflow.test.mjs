// The verdict-gate demo workflow's own shape (.github/workflows/
// verdict-gate-demo.yml): the kit's demonstration of the dual-gate merge
// discipline, in the trigger shape the consumer callers are being moved to
// (the estate companion change, brimcapitalgroup/opencode-config-mac-dev
// #265), so the demo exercises the arming flow the estate is adopting.
//
// The trigger contract pinned here (the label-arming redesign):
//   - The ONLY trigger is pull_request with types
//     [opened, synchronize, reopened, labeled]. The retired
//     `issue_comment` re-run appears in no executable line of the file
//     (the header comment narrates the retirement): it is a
//     zizmor dangerous-triggers finding (an outside actor authors the
//     comment text that causes the run), the kit's own workflow policy
//     denies it for every kit workflow (PRIVILEGED_TRIGGERS, empty
//     allowlist), and the estate's measured run record for its caller
//     workflow - 32 comment-triggered runs: 26 cancelled by the
//     concurrency group, 5 typed-refusal failures, 1 marker green-flip
//     success - shows the honest case is the untrusted-text surface, not
//     a broken trigger.
//   - The job arms on the owner-controlled writer variable and NEVER skips
//     for any event reason: every push to the pull request
//     (opened/synchronize/reopened) runs the gate fail-closed (the typed
//     refusal is the pending state the required check reports), and every
//     labeled event - including labels unrelated to the verdict - runs the
//     full gate again. There is deliberately no label filter: GitHub's
//     documented required-status-check semantics count a skipped job as
//     Success ("A job is skipped by a conditional -> the job reports
//     Success"; successful check statuses are success, skipped, and
//     neutral), so a label-gated skip would let any triage actor flip a
//     RED gate to a skipped-as-success check once this job is marked
//     required. The only skip left is `vars.RELEASE_JUDGE_BOT_LOGIN != ''`
//     - the owner's disarm decision, inert while the demo is
//     non-required. The driver-applied `judge-panel-passed` verdict label
//     is the green-flip moment, but the label only ARMS the run; it never
//     AUTHORIZES the pass.
//   - The marker contract is untouched: the gate module reads the pull
//     request's comments through the GitHub API itself, and the pass
//     still requires the registered `VERDICT-PANEL: APPROVED` marker
//     from the one declared writer attesting the pull request's CURRENT
//     head sha plus every required check concluded success on that head.
//     The workflow's only `github.event.` surfaces are the pull request
//     number (pr-number) - never comment content, never the label, never
//     the comment-causing action - so a comment or a label can never
//     smuggle state into the run.
//   - The concurrency group keys on the pull request number, so the
//     push-triggered and label-triggered runs of one pull request
//     cancel each other: the newest event's verdict is the one that
//     lands.
//
// House idiom (the secret-probe-workflow.test.mjs precedent): the yaml
// parser for structure, checkWorkflow for the policy, assertions over the
// parsed document; node:test describe/it and node:assert/strict only.
//
// Run: node --test tests/verdict-gate-demo-workflow.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseDocument } from "yaml";

import { checkWorkflow } from "../scripts/workflow-policy.mjs";
import { REPO_ROOT } from "./helpers/fixtures.mjs";

// toLines - the workflow text as its lines (the executable-text scoping for
// the trigger-token rows: the header comment may narrate the retirement, an
// executable line may not carry the token).
const toLines = (source) => source.split("\n");

const WORKFLOW_PATH = ".github/workflows/verdict-gate-demo.yml";
const text = readFileSync(path.join(REPO_ROOT, WORKFLOW_PATH), "utf8");
const document = parseDocument(text);
const workflow = document.toJS();

const ACTION_PATH = "actions/verdict-gate";
const actionText = readFileSync(path.join(REPO_ROOT, ACTION_PATH, "action.yml"), "utf8");

const PULL_REQUEST_TYPES = ["opened", "synchronize", "reopened", "labeled"];
const JOB_KEY = "verdict-gate-demo";
const IF_SCALAR = "${{ vars.RELEASE_JUDGE_BOT_LOGIN != '' }}";
const MARKER_LITERAL = "VERDICT-PANEL: APPROVED";

describe("the verdict-gate demo workflow (the fail-closed dual-gate demonstration)", () => {
  it("passes the full workflow policy with zero violations", () => {
    assert.deepEqual(checkWorkflow(WORKFLOW_PATH, text), []);
  });

  it("triggers on pull_request alone, with the four arming types in order", () => {
    assert.deepEqual(Object.keys(workflow.on ?? {}), ["pull_request"], "pull_request is the only trigger");
    assert.deepEqual(workflow.on.pull_request.types, PULL_REQUEST_TYPES);
  });

  it("carries no issue_comment re-run and no other privileged trigger in any executable line", () => {
    const executable = toLines(text)
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    assert.equal(
      executable.includes("issue_comment"),
      false,
      "the retired issue_comment trigger appears in no executable line (the header comment may narrate the retirement)",
    );
    assert.equal(executable.includes("pull_request_target"), false);
    assert.equal(executable.includes("workflow_run"), false);
  });

  it("never reads comment content from the event: the marker is read through the API by the gate module", () => {
    assert.equal(
      text.includes("github.event.comment"),
      false,
      "comment text must never enter the workflow context; the module fetches the comments itself",
    );
    assert.equal(
      actionText.includes("github.event.comment"),
      false,
      "the composite action carries no comment-content surface either",
    );
    assert.match(
      actionText,
      /run:\s*node "\$GITHUB_ACTION_PATH\/verdict-gate\.mjs"/,
      "the gate step runs the module that walks the comments API",
    );
  });

  it("keeps the fail-closed guard on the job: the owner-controlled disarm is the only skip", () => {
    assert.equal(workflow.jobs?.[JOB_KEY]?.if, IF_SCALAR);
  });

  it("never gates on the label: no judge-panel-passed reference in any executable line", () => {
    const executable = toLines(text)
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    assert.equal(
      executable.includes("judge-panel-passed"),
      false,
      "the arming label is doctrine in comments, never a mechanical input: a label-gated skip would be skipped-as-Success for a required check",
    );
  });

  it("keeps the marker contract inputs: the literal, the declared writer, this pull request's number", () => {
    const steps = workflow.jobs?.[JOB_KEY]?.steps ?? [];
    const gate = steps.find((step) => typeof step?.uses === "string" && step.uses.startsWith(`./${ACTION_PATH}`));
    assert.ok(gate, "the demo calls the local composite action of the current head");
    assert.equal(gate.with?.marker, MARKER_LITERAL);
    assert.equal(gate.with?.writer, "${{ vars.RELEASE_JUDGE_BOT_LOGIN }}");
    assert.equal(gate.with?.["pr-number"], "${{ github.event.pull_request.number }}");
    assert.equal(gate.with?.repo, "matthew-dresden/opencode-release-kit");
  });

  it("keys the concurrency group on the pull request number so push and label runs cancel each other", () => {
    assert.equal(workflow.concurrency?.group, `verdict-gate-demo-\${{ github.event.pull_request.number }}`);
    assert.equal(workflow.concurrency?.["cancel-in-progress"], true);
  });
});
