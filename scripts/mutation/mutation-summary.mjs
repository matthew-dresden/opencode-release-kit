// The mutation summary builder (AzDO #2963 phase 1): the pure core and the
// CLI the reusable mutation-report workflow invokes. The workflow checks this
// repository out at the caller's kit-ref pin and runs this module against the
// caller's Stryker JSON report - the score math, the survivor enumeration,
// the markdown escaping and the append-mode summary write live HERE, under
// unit test, not inline in the workflow (the release scripts' precedent:
// thin env-passing wrappers inline, tested modules in scripts/).
//
// Pure core: buildMutationSummary(report) -> { markdown, score, survivors }.
//   - score = (Killed + Timeout) / (Killed + Timeout + Survived + NoCoverage),
//     Stryker's own formula (theIgnored/CompileError/RuntimeError classes are
//     excluded from the valid set, same as Stryker's);
//   - survivors render as a bounded table (first 25) with every cell escaped
//     (backslash doubled, pipe escaped, control characters collapsed, length
//     clamped): the report's file keys are PR-tree-controlled, so a hostile
//     file name must not break the markdown table or inject content into the
//     CI-branded summary page;
//   - a report with no files entry, or with zero valid mutants, is a typed
//     refusal - the run is unusable and must fail loud, never render 0%.
//
// CLI: node scripts/mutation/mutation-summary.mjs [reportPath]
//   reportPath defaults to reports/mutation/mutation.json (the workflow's
//   jsonReporter location). GITHUB_STEP_SUMMARY must be set; the summary is
//   APPENDED (the runner may already hold other step summaries), and the
//   score line goes to stdout for the job log.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const CELL_MAX_LENGTH = 200;
export const SURVIVOR_CAP = 25;

// Backslash doubles first (so the escape of the pipe is not itself escaped),
// pipes escape so a hostile file name cannot break the table cell, control
// characters collapse to spaces so nothing rides a newline out of a cell,
// and the whole cell clamps to a bounded length.
export function escapeCell(value) {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/[\r\n\t]/g, " ")
    .slice(0, CELL_MAX_LENGTH);
}

export class MutationSummaryRefusal extends Error {
  constructor(message) {
    super(`mutation-summary: ${message}`);
    this.name = "MutationSummaryRefusal";
  }
}

export function buildMutationSummary(report) {
  if (!report || typeof report !== "object" || !report.files || typeof report.files !== "object") {
    throw new MutationSummaryRefusal("the Stryker JSON report carries no files entry - the run is unusable");
  }
  const counts = {};
  const survivors = [];
  for (const [name, file] of Object.entries(report.files)) {
    for (const mutant of file.mutants || []) {
      counts[mutant.status] = (counts[mutant.status] || 0) + 1;
      if (mutant.status === "Survived") {
        survivors.push({
          name,
          line: mutant.location && mutant.location.start ? mutant.location.start.line : null,
          mutator: mutant.mutatorName || "unknown",
        });
      }
    }
  }
  const get = (status) => counts[status] || 0;
  const detected = get("Killed") + get("Timeout");
  const valid = detected + get("Survived") + get("NoCoverage");
  if (valid === 0) {
    throw new MutationSummaryRefusal("the Stryker JSON report carries zero valid mutants - the run is unusable");
  }
  const score = (100 * detected) / valid;

  let markdown = "## Mutation report (StrykerJS, advisory)\n\n";
  markdown += `**Mutation score: ${score.toFixed(2)}%** - ${detected} killed-or-timeout of ${valid} valid mutants\n\n`;
  markdown += "| Status | Count |\n|---|---|\n";
  for (const status of ["Killed", "Timeout", "Survived", "NoCoverage", "CompileError", "RuntimeError", "Ignored"]) {
    if (get(status)) markdown += `| ${status} | ${get(status)} |\n`;
  }
  if (survivors.length > 0) {
    markdown += `\n### Surviving mutants (${Math.min(SURVIVOR_CAP, survivors.length)} of ${survivors.length} shown - the full list rides the mutation-report artifact)\n\n`;
    markdown += "| File | Line | Mutator |\n|---|---|---|\n";
    for (const survivor of survivors.slice(0, SURVIVOR_CAP)) {
      const line = survivor.line === null ? "?" : escapeCell(survivor.line);
      markdown += `| ${escapeCell(survivor.name)} | ${line} | ${escapeCell(survivor.mutator)} |\n`;
    }
  }
  markdown += "\nAdvisory by design (AzDO #2963 phase 1): `thresholds.break` is `null`, so a low score never fails this job and the check is not in the verdict gate's required list. The score becomes a required gate only after it stabilizes.\n";
  return { markdown, score, survivors, counts, valid, detected };
}

export function main(argv, env) {
  const reportPath = argv[2] || "reports/mutation/mutation.json";
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) {
    throw new MutationSummaryRefusal("GITHUB_STEP_SUMMARY is not set - the summary has nowhere to land; set it (the runner provides it) or point it at a file for local runs");
  }
  const { markdown, score, survivors } = buildMutationSummary(JSON.parse(readFileSync(reportPath, "utf8")));
  writeFileSync(summaryPath, markdown, { flag: "a" });
  process.stdout.write(`mutation score: ${score.toFixed(2)}% (${survivors.length} surviving mutant(s))\n`);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  // house CLI convention: at most one positional (the report path,
  // defaulted), typed refusals on stderr with exit 1 - fail fast, never a
  // silent fallback.
  try {
    assert.ok(process.argv.length <= 3, `usage: node ${process.argv[1]} [reportPath]`);
    main(process.argv, process.env);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
