import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("OpenAPI 3.1 spec and Postman collection parse cleanly and document all core WorkSphere route groups", () => {
  const spec = JSON.parse(readFileSync(path.join(root, "docs/api/openapi.json"), "utf8"));
  assert.equal(spec.openapi, "3.1.0");
  const requiredPaths = [
    "/api/v1/health",
    "/api/v1/auth/login",
    "/api/v1/organizations",
    "/api/v1/organizations/{organizationId}/projects",
    "/api/v1/organizations/{organizationId}/tasks/{taskId}",
    "/api/v1/organizations/{organizationId}/invitations",
    "/api/v1/organizations/{organizationId}/teams",
    "/api/v1/organizations/{organizationId}/analytics/overview",
    "/api/v1/organizations/{organizationId}/events/stream",
    "/api/v1/organizations/{organizationId}/integrations",
    "/api/v1/integrations/webhooks/{provider}/{organizationId}"
  ];
  for (const p of requiredPaths) {
    assert.ok(spec.paths[p], `OpenAPI spec missing documented path ${p}`);
  }

  const projectList = spec.paths["/api/v1/organizations/{organizationId}/projects/{projectId}/attachments"].get;
  assert.equal(projectList.parameters.find((parameter) => parameter.name === "limit").schema.maximum, 100);
  assert.equal(projectList.parameters.find((parameter) => parameter.name === "offset").schema.maximum, 100000);
  const projectUpload = spec.paths["/api/v1/organizations/{organizationId}/projects/{projectId}/attachments"].post;
  assert.ok(projectUpload.parameters.some((parameter) => parameter.name === "X-Attachment-Filename"));
  assert.ok(projectUpload.parameters.some((parameter) => parameter.name === "Idempotency-Key"));
  assert.equal(projectUpload.requestBody.content["application/octet-stream"].schema.format, "binary");
  assert.ok(projectUpload.responses["200"] && projectUpload.responses["201"]);
  assert.equal(spec.paths["/api/v1/organizations/{organizationId}/attachments/{attachmentId}"].delete.responses["200"].content["application/json"].schema.$ref, "#/components/schemas/AttachmentDeletionEnvelope");
  const collection = JSON.parse(readFileSync(path.join(root, "postman/WorkSphere.postman_collection.json"), "utf8"));
  assert.match(collection.info.schema, /v2\.1\.0\/collection\.json/);
  assert.ok(Array.isArray(collection.item) && collection.item.length >= 4);

  const envRaw = readFileSync(path.join(root, "postman/WorkSphere.local.postman_environment.json"), "utf8");
  const env = JSON.parse(envRaw);
  assert.ok(Array.isArray(env.values));
  const envKeys = new Set();
  for (const entry of env.values) {
    assert.doesNotMatch(entry.key, /hmac|secret|password|token|session/i, `Environment key must not store secret: ${entry.key}`);
    envKeys.add(entry.key);
  }

  // Every {{variable}} referenced in the Postman collection must resolve to the safe environment template
  const collectionRaw = JSON.stringify(collection);
  for (const match of collectionRaw.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)) {
    assert.ok(envKeys.has(match[1]), `Postman collection references undefined variable {{${match[1]}}}`);
  }
  assert.doesNotMatch(collectionRaw, /postgres(?:ql)?:\/\/[^:\s"]+:[^@\s"]+@/i);
  assert.doesNotMatch(JSON.stringify(spec), /postgres(?:ql)?:\/\/[^:\s"]+:[^@\s"]+@/i);
});


test("OpenAPI and Postman document scanner-gated private attachment contracts", () => {
  const spec = JSON.parse(readFileSync(path.join(root, "docs/api/openapi.json"), "utf8"));
  const expected = [
    ["/api/v1/organizations/{organizationId}/projects/{projectId}/attachments", "get"],
    ["/api/v1/organizations/{organizationId}/projects/{projectId}/attachments", "post"],
    ["/api/v1/organizations/{organizationId}/tasks/{taskId}/attachments", "get"],
    ["/api/v1/organizations/{organizationId}/tasks/{taskId}/attachments", "post"],
    ["/api/v1/organizations/{organizationId}/attachments/{attachmentId}", "get"],
    ["/api/v1/organizations/{organizationId}/attachments/{attachmentId}", "delete"],
    ["/api/v1/organizations/{organizationId}/attachments/{attachmentId}/content", "get"]
  ];
  for (const [pathName, method] of expected) {
    assert.ok(spec.paths[pathName]?.[method]);
    assert.deepEqual(spec.paths[pathName][method].security, [{ cookieAuth: [] }]);
  }
  for (const [pathName, method] of expected.filter(([, method]) => method === "post")) {
    assert.ok(spec.paths[pathName][method].requestBody.content["application/octet-stream"]);
    assert.ok(spec.paths[pathName][method].responses["503"], "Uploads document fail-closed unavailable dependencies");
  }
  const collection = JSON.parse(readFileSync(path.join(root, "postman/WorkSphere.postman_collection.json"), "utf8"));
  const folder = collection.item.find((item) => item.name === "Attachments - private and scanner-gated");
  assert.ok(folder);
  const urls = folder.item.map((item) => item.request.url);
  assert.ok(urls.some((url) => url.includes("/projects/{{projectId}}/attachments")));
  assert.ok(urls.some((url) => url.includes("/tasks/{{taskId}}/attachments")));
  assert.ok(urls.some((url) => url.includes("/attachments/00000000-0000-4000-8000-000000000004/content")));
  assert.match(folder.description, /503 SCANNER_UNAVAILABLE/);
});
