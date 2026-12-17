/**
 * Runs the FairFile walkthrough against the isolated QA preview (never production). The workflow that calls it
 * deploys the preview, makes one fictional test account and removes both afterwards.
 */
import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.QA_BASE_URL ?? "";
if (!/^https:\/\/[a-z0-9-]+\.cyfsa-navigator-staging\.pages\.dev$/.test(baseURL)) {
  throw new Error("QA_BASE_URL must be a preview of the isolated QA project.");
}

export default defineConfig({
  testDir: ".",
  testMatch: /\.qa\.spec\.ts$/,
  timeout: 180_000,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  use: { ...devices["Desktop Chrome"], baseURL, trace: "off", screenshot: "off", video: "off" },
});
