import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRepoFile(relPath) {
  return readFileSync(path.join(root, relPath), "utf8");
}

test("Dockerfiles run as non-root users, pin major runtime images, and avoid secret literals", () => {
  const dockerfiles = [
    "infrastructure/docker/frontend.Dockerfile",
    "infrastructure/docker/backend.Dockerfile",
    "infrastructure/docker/analytics.Dockerfile",
    "infrastructure/docker/workers.Dockerfile"
  ];
  for (const file of dockerfiles) {
    const content = readRepoFile(file);
    assert.match(content, /^USER worksphere$/m, `${file} must switch to non-root USER worksphere`);
    assert.doesNotMatch(content, /:latest\b/i, `${file} must pin runtime versions instead of :latest`);
    assert.doesNotMatch(content, /COPY\s+[^\n]*\.env/i, `${file} must not copy .env files`);
  }

  const dockerignore = readRepoFile(".dockerignore");
  for (const rule of [
    ".env",
    "**/.env",
    "**/.env.*",
    "**/node_modules",
    "**/.venv",
    "**/.next",
    "**/.next-live",
    ".git",
    "postman/*local*environment*.json",
    "docs/submission/*-packages/*.zip",
    "/frontend-structure.txt",
    "**/*.diagnostic-backup",
    "**/*.tmp"
  ]) {
    assert.ok(dockerignore.includes(rule), `.dockerignore must exclude ${rule}`);
  }

  const gitignore = readRepoFile(".gitignore");
  for (const rule of [
    "postman/*local*environment*.json",
    "docs/submission/*-packages/*.zip",
    "/frontend-structure.txt",
    "**/*.diagnostic-backup",
    "backend/test/unit/__codex-write-check.tmp"
  ]) {
    assert.ok(gitignore.includes(rule), `.gitignore must exclude ${rule}`);
  }
});

test("compose.yml enforces internal network isolation, auth separation, and matches env.template keys", () => {
  const compose = readRepoFile("infrastructure/docker/compose.yml");
  const envTemplate = readRepoFile("infrastructure/docker/env.template");

  assert.match(compose, /backend_internal:\s*\r?\n\s*driver:\s*bridge\s*\r?\n\s*internal:\s*true/);
  assert.match(compose, /postgres:17-alpine/);
  assert.match(compose, /redis:7-alpine/);
  // Auth service must never receive business DB URL or analytics signing keys in compose
  const authBlock = compose.split(/analytics:/)[0].split(/auth:/)[1];
  assert.doesNotMatch(authBlock, /\bDATABASE_URL:/);
  assert.doesNotMatch(authBlock, /ANALYTICS_SERVICE_HMAC_KEY:/);

  const requiredTemplateKeys = [
    "NODE_ENV",
    "CORS_ORIGINS",
    "WORKSPHERE_API_ORIGIN",
    "DATABASE_URL",
    "WORKSPHERE_AUTH_DATABASE_URL",
    "WORKSPHERE_AUTH_TICKET_KEY",
    "WORKSPHERE_ANALYTICS_HMAC_KEY",
    "WORKSPHERE_ANALYTICS_REDIS_URL",
    "WORKSPHERE_ANALYTICS_DATABASE_URL",
    "WORKSPHERE_REDIS_URL"
  ];
  for (const key of requiredTemplateKeys) {
    assert.match(envTemplate, new RegExp(`^${key}=`, "m"), `env.template missing ${key}`);
  }
  assert.doesNotMatch(envTemplate, /localhost:\d+.*prod/i);
  assert.match(compose, /WORKSPHERE_REDIS_URL:\s*\$\{WORKSPHERE_REDIS_URL:\?Set authenticated worker Redis URL\}/);
  assert.doesNotMatch(compose, /WORKSPHERE_REDIS_URL:\s*\$\{[^}]*:-/);
});
