import { defineConfig, devices } from "@playwright/test";

/** The same in every worker, which inherit it: tests that share an account find it by this. */
process.env.E2E_RUN ??= `${Date.now()}`;

const viewport = { width: 1440, height: 900 };

/**
 * End-to-end tests against a running VIA stack (Docker Compose: web, api, worker,
 * postgres, redis, minio). They do not start servers themselves:
 *
 *   docker compose up -d --build
 *   pnpm --filter @via/web exec playwright install chromium firefox webkit   # once
 *   pnpm --filter @via/web e2e
 *
 * Everything runs in Chromium, and the way through Studio also in Firefox and in WebKit, the engine of Safari. With
 * Chromium alone: `pnpm --filter @via/web e2e --project=chromium`. Point them elsewhere with E2E_BASE_URL.
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "off",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], viewport } },
    { name: "firefox", testMatch: "studio.spec.ts", dependencies: ["chromium"], use: { ...devices["Desktop Firefox"], viewport } },
    { name: "webkit", testMatch: "studio.spec.ts", dependencies: ["chromium"], use: { ...devices["Desktop Safari"], viewport, deviceScaleFactor: 1 } }, // 2 is slow without a graphics card
  ],
});
