import { defineConfig } from "@playwright/test";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const apiPort = Number(process.env.WORKSPHERE_E2E_API_PORT ?? 4311);
const webPort = Number(process.env.WORKSPHERE_E2E_WEB_PORT ?? 3101);
const baseURL = `http://127.0.0.1:${webPort}`;
const nodeExecutable = process.execPath;
const nextCli = resolve(process.cwd(), "node_modules/next/dist/bin/next");
const mockApiOrigin = `http://127.0.0.1:${apiPort}`;
const reuseExistingServer = process.env.WORKSPHERE_E2E_REUSE_EXISTING_SERVERS === "1";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  outputDir: resolve(tmpdir(), `worksphere-playwright-${process.pid}`),
  use: {
    baseURL,
    browserName: "chromium",
    channel: "chrome",
    headless: true,
    screenshot: "off",
    trace: "off"
  },
  webServer: [
    {
      command: `"${nodeExecutable}" e2e/mock-api-server.mjs`,
      url: `${mockApiOrigin}/__health`,
      reuseExistingServer,
      timeout: 30_000,
      stdout: "ignore",
      stderr: "pipe",
      env: { WORKSPHERE_MOCK_API_PORT: String(apiPort) }
    },
    {
      command: `"${nodeExecutable}" "${nextCli}" dev --hostname 127.0.0.1 --port ${webPort}`,
      url: baseURL,
      reuseExistingServer,
      timeout: 120_000,
      stdout: "ignore",
      stderr: "pipe",
      env: {
        WORKSPHERE_API_ORIGIN: mockApiOrigin,
        NEXT_TELEMETRY_DISABLED: "1"
      }
    }
  ]
});
