/**
 * Authenticated browser harness. Runs the real app in Edge (or Chromium) against a dev server whose Firebase is a
 * synthetic-owner stub (E2E_MOCK_AUTH=1, serve-only), with /api answered by e2e/backend.ts through the real route
 * handlers. Not part of `vitest run`. Not part of any production build.
 */
import { defineConfig } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT || 4273);

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
    viewport: { width: 1024, height: 900 },
    launchOptions: {
      executablePath: process.env.E2E_BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    },
  },
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    env: { E2E_MOCK_AUTH: "1", DISABLE_HMR: "true" },
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
