#!/usr/bin/env node
// Runs the workflow and governance policy (scripts/workflow-policy.mjs) over a
// checkout and fails the process on any violation.
//
// Usage: node scripts/check-workflows.mjs [repo-root]
// The root defaults to the repository containing this script. Exit 0 when the
// policy holds; exit 1 with one line per violation otherwise.
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkRepository } from "./workflow-policy.mjs";

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = process.argv[2] ? path.resolve(process.argv[2]) : defaultRoot;

const violations = checkRepository(root);

if (violations.length > 0) {
  process.stderr.write(`workflow policy FAILED with ${violations.length} violation(s):\n`);
  for (const { file, rule, message } of violations) {
    process.stderr.write(`  - ${file}: [${rule}] ${message}\n`);
  }
  process.exit(1);
}

process.stdout.write(`workflow policy: OK (${root})\n`);
