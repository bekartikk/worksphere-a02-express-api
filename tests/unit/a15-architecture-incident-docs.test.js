import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRepoFile(relPath) {
  return readFileSync(path.join(root, relPath), "utf8");
}

test("Architecture overview, integration spec, and incident response playbooks/reports exist and contain verified references", () => {
  const overview = readRepoFile("docs/architecture/OVERVIEW.md");
  const integrations = readRepoFile("docs/architecture/INTEGRATIONS.md");
  const irReadme = readRepoFile("docs/incident-reports/README.md");
  const ir1 = readRepoFile("docs/incident-reports/IR-2026-001-analytics-token-handoff-and-signing-parity.md");
  const ir2 = readRepoFile("docs/incident-reports/IR-2026-002-sse-teardown-deadlock-and-timeout.md");

  assert.match(overview, /flowchart LR/);
  assert.match(overview, /withTenantContext/);
  assert.match(integrations, /resolveAndVerifySafeHost/);
  assert.match(irReadme, /SEV-1/);
  assert.match(irReadme, /Runbook A/);
  assert.match(ir1, /session_token_hash/);
  assert.match(ir2, /onClose/);
});
