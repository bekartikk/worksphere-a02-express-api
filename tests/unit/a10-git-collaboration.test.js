import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRepoFile(relPath) {
  return readFileSync(path.join(root, relPath), "utf8");
}

test("Git collaboration templates and contributor guidelines exist with required security checklists", () => {
  const prTemplate = readRepoFile(".github/PULL_REQUEST_TEMPLATE.md");
  const bugTemplate = readRepoFile(".github/ISSUE_TEMPLATE/bug_report.md");
  const featureTemplate = readRepoFile(".github/ISSUE_TEMPLATE/feature_request.md");
  const codeowners = readRepoFile(".github/CODEOWNERS");
  const contributing = readRepoFile("CONTRIBUTING.md");

  assert.match(prTemplate, /withTenantContext/);
  assert.match(prTemplate, /FORCE ROW LEVEL SECURITY/);
  assert.match(prTemplate, /git diff --check/);
  assert.match(bugTemplate, /Reproduction Steps/);
  assert.match(featureTemplate, /Security & Migration Impact/);
  assert.match(codeowners, /\/database\//);
  assert.match(contributing, /Conventional Commits/);
});

test("Recent Git commit subjects follow Conventional Commits format", () => {
  const output = execFileSync("git", ["log", "-n", "10", "--format=%s"], {
    cwd: root,
    encoding: "utf8"
  }).trim();
  const subjects = output.split(/\r?\n/).filter(Boolean);
  assert.ok(subjects.length >= 5, "Expected at least 5 historical commits");
  const conventional = /^(feat|fix|chore|docs|test|ci|refactor|security)(\([a-z0-9-]+\))?: .{4,}$/;
  for (const subject of subjects) {
    assert.match(subject, conventional, `Unexpected commit subject format: ${subject}`);
  }
});
