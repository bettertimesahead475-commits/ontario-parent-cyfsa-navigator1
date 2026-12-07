/**
 * Authenticated browser harness. Runs the real app in a browser against a dev server whose Firebase is a
 * synthetic-owner stub (E2E_MOCK_AUTH=1, serve-only), with /api answered by e2e/backend.ts through the real route
 * handlers. Not part of `vitest run`. Not part of any production build.
 *
 * Browser selection: E2E_BROWSER_PATH if set; otherwise the Windows Edge install if present; otherwise Playwright's
 * bundled Chromium (CI installs it with `npx playwright install chromium`).
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

// Playwright starts webServer.command in the config folder (e2e/), which has no index.html; start Vite in the repo root.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.E2E_PORT || 4273);
const HOST = "127.0.0.1";
const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const executablePath = process.env.E2E_BROWSER_PATH || (existsSync(EDGE) ? EDGE : undefined);

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  fullyParallel: false, // serial within a file (the journey shares one backend)
  workers: 1,
  retries: 0,
  timeout: 90_000,
  reporter: [["list"]],
  use: {
    baseURL: `http://${HOST}:${PORT}`,
    trace: "off",
    viewport: { width: 1024, height: 900 },
    launchOptions: executablePath ? { executablePath } : {},
  },
  webServer: {
    command: `npx vite --host ${HOST} --port ${PORT} --strictPort`,
    url: `http://${HOST}:${PORT}/`,
    env: { E2E_MOCK_AUTH: "1", VITE_E2E_LEGACY_WORKSPACE: "1", DISABLE_HMR: "true" },
    reuseExistingServer: !process.env.CI,
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 240_000,
  },
});
