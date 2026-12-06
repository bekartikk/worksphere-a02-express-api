import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRepoFile(relPath) {
  return readFileSync(path.join(root, relPath), "utf8");
}

test("CI workflow runs backend, workers, analytics, frontend, and contract checks with least-privilege permissions", () => {
  const ci = readRepoFile(".github/workflows/ci.yml");
  assert.match(ci, /permissions:\s*\r?\n\s*contents:\s*read/);
  assert.match(ci, /uses:\s*actions\/checkout@v4/);
  assert.match(ci, /node-version:\s*"22"/);
  assert.match(ci, /python-version:\s*"3\.12"/);
  assert.match(ci, /npm run check/);
  assert.match(ci, /npm run test:unit/);
  assert.match(ci, /pytest/);
  assert.match(ci, /WORKSPHERE_API_ORIGIN:\s*https:\/\//);
  assert.doesNotMatch(ci, /\$\{\{\s*secrets\./);

  const releaseGate = readRepoFile(".github/workflows/release-gate.yml");
  assert.match(releaseGate, /workflow_dispatch:/);
  assert.match(releaseGate, /environment:\s*\$\{\{\s*inputs\.target_environment\s*\}\}/);
  assert.match(releaseGate, /permissions:\s*\r?\n\s*contents:\s*read/);
});

test("CI and release workflows enforce concurrency cancellation, locked backend installs, and zero embedded credentials", () => {
  const ci = readRepoFile(".github/workflows/ci.yml");
  const releaseGate = readRepoFile(".github/workflows/release-gate.yml");
  assert.match(ci, /cancel-in-progress:\s*true/);
  assert.match(ci, /npm ci --no-audit --no-fund/);
  for (const workflow of [ci, releaseGate]) {
    assert.doesNotMatch(workflow, /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/i);
    assert.doesNotMatch(workflow, /-----BEGIN [A-Z ]*PRIVATE KEY-----/);
  }
});
