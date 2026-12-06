#!/usr/bin/env node
// Runs the workflow and governance policy (scripts/workflow-policy.mjs) over a
// checkout and fails the process on any violation.
//
// Usage: node scripts/check-workflows.mjs [repo-root]
// The root defaults to the repository containing this script.
//
// Input: the optional RELEASE_BOT_LOGIN environment variable (the repository
// variable naming the release bot exempt from version-immutability) is validated
// by the policy: unset or empty is valid, otherwise it must be a GitHub App bot
// login ending in "[bot]". The CI workflow-policy job passes it through the
// step's env. Nothing else is read from the environment.
//
// Exit 0 when the policy holds; exit 1 with one line per violation otherwise.
// When the policy cannot read an input (invalid YAML, an unreadable `on`, a
// missing workflows directory) the error is not caught: node prints it, naming
// the file, and exits non-zero (1) without a violation list.
import path from "node:path";
import { fileURLToPath } from "node:url";

import { RELEASE_BOT_LOGIN_VARIABLE, checkRepository } from "./workflow-policy.mjs";

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = process.argv[2] ? path.resolve(process.argv[2]) : defaultRoot;

const violations = checkRepository(root, { releaseBotLogin: process.env[RELEASE_BOT_LOGIN_VARIABLE] });

if (violations.length > 0) {
  process.stderr.write(`workflow policy FAILED with ${violations.length} violation(s):\n`);
  for (const { file, rule, message } of violations) {
    process.stderr.write(`  - ${file}: [${rule}] ${message}\n`);
  }
  process.exit(1);
}

process.stdout.write(`workflow policy: OK (${root})\n`);
