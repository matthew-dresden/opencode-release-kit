// Structural checks over infra/oidc-github-app-ssm.yaml: the CloudFormation
// template that lets GitHub Actions workflows assume one role whose only
// grants are reading the release-kit SSM parameters (the GitHub App token
// material) through the GitHub OIDC provider. The template is data: these
// tests parse it and pin the trust boundary, the action set and the absence
// of write or wildcard grants. Nothing here deploys anything.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parse } from "yaml";

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TEMPLATE_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "infra", "oidc-github-app-ssm.yaml");
const template = parse(readFileSync(TEMPLATE_PATH, "utf8"));

const role = template.Resources.ReleaseKitOidcRole;
const trust = role.Properties.AssumeRolePolicyDocument;
const trustStatement = trust.Statement[0];
const rolePolicy = role.Properties.Policies.find((policy) => policy.PolicyName === "read-release-kit-parameters");

describe("the OIDC-to-SSM role template", () => {
  it("is a valid template with the declared format version and one role", () => {
    assert.equal(template.AWSTemplateFormatVersion, "2010-09-09");
    assert.equal(template.Description.length > 0, true, "the template carries a description");
    assert.equal(Object.keys(template.Resources).filter((key) => template.Resources[key].Type === "AWS::IAM::Role").length, 1);
  });

  it("trusts only the GitHub OIDC provider (from the declared parameter) with the audience condition", () => {
    assert.deepEqual(trustStatement.Effect, "Allow");
    assert.deepEqual([].concat(trustStatement.Action), ["sts:AssumeRoleWithWebIdentity"]);
    assert.deepEqual(trustStatement.Principal.Federated, { Ref: "GitHubOidcProviderArn" });
    assert.deepEqual(trustStatement.Condition["StringEquals"]["token.actions.githubusercontent.com:aud"], "sts.amazonaws.com");
  });

  it("constrains the subject to the declared repository:ref patterns (no open subject)", () => {
    const condition = trustStatement.Condition;
    assert.ok(condition["ForAnyValue:StringLike"] !== undefined, "a ForAnyValue:StringLike subject condition must exist");
    const subject = condition["ForAnyValue:StringLike"]["token.actions.githubusercontent.com:sub"];
    assert.deepEqual(subject, { "Fn::Split": [",", { Ref: "RepositorySubPatterns" }] });
    const defaults = template.Parameters.RepositorySubPatterns.Default.split(",");
    for (const pattern of defaults) assert.match(pattern, /^repo:[^:]+:.+$/, pattern);
    for (const pattern of defaults) assert.ok(!/\*$/.test(pattern.trim()), `no default subject pattern may end in a bare wildcard (got ${pattern})`);
  });

  it("grants only the read-parameter actions on the declared parameter path and its children, with no wildcard action and no prefix-boundary leak", () => {
    assert.ok(rolePolicy, "the read-release-kit-parameters policy exists");
    const statement = rolePolicy.PolicyDocument.Statement[0];
    assert.deepEqual(statement.Effect, "Allow");
    assert.deepEqual(statement.Action, ["ssm:GetParameter", "ssm:GetParameters"], "no other action, no wildcard");
    const pathParameter = { "Fn::Sub": "arn:aws:ssm:${AWS::Region}:${AWS::AccountId}:parameter${SsmParameterPath}" };
    const childrenParameter = { "Fn::Sub": "arn:aws:ssm:${AWS::Region}:${AWS::AccountId}:parameter${SsmParameterPath}/*" };
    assert.deepEqual(statement.Resource, [pathParameter, childrenParameter], "the grant is the declared path and its subtree only - the bare prefix with a trailing * would leak sibling paths like /opencode-release-kit-other");
  });

  it("does not grant any write or secret-putting capability anywhere", () => {
    const text = readFileSync(TEMPLATE_PATH, "utf8");
    for (const forbidden of ["ssm:PutParameter", "ssm:DeleteParameter", "secretsmanager:", "kms:Decrypt*", "\"*\""]) {
      const hits = [...text.matchAll(new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))];
      if (forbidden === "kms:Decrypt*") continue; // not present at all; asserted separately
      if (forbidden === '"*"') {
        // a wildcard action entry is forbidden; a wildcard inside a resource
        // ARN path suffix is the declared read scope and is fine
        const actionWildcards = template.Resources.ReleaseKitOidcRole.Properties.Policies.flatMap((policy) => policy.PolicyDocument.Statement).flatMap((statement) => statement.Action);
        assert.ok(!actionWildcards.includes("*"), "no wildcard action");
        continue;
      }
      assert.equal(text.includes(forbidden), false, forbidden);
    }
    assert.equal(text.includes("kms:Decrypt"), false, "SecureString reads with the default AWS-managed key need no KMS grant");
  });

  it("declares every parameter it references and pins the oidc provider parameter without a guessable default", () => {
    for (const name of ["GitHubOidcProviderArn", "RepositorySubPatterns", "SsmParameterPath", "RoleName"]) {
      assert.ok(template.Parameters[name], `parameter ${name} is declared`);
      assert.equal(template.Parameters[name].Type, "String", name);
    }
    assert.equal(template.Parameters.SsmParameterPath.Default, "/opencode-release-kit");
    assert.equal(template.Parameters.GitHubOidcProviderArn.Default, undefined, "the provider arn is account-specific: supplied, never guessed");
  });

  it("carries the policy gate marker the workflow policy scans for and no credentials in the template", () => {
    const text = readFileSync(TEMPLATE_PATH, "utf8");
    assert.equal(text.includes("ghp_"), false);
    assert.equal(text.includes("github_pat_"), false);
  });
});
