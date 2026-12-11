import { defineConfig, devices } from "@playwright/test";

/**
 * Accessibility checks (axe-core, WCAG 2.1 AA) for the app UI and the website. Both run from
 * their production builds: build app/ and web/ first (`npm run build` in each).
 */
export default defineConfig({
  testDir: "a11y",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: { ...devices["Desktop Chrome"], viewport: { width: 1100, height: 760 } },
  webServer: [
    {
      command: "npx vite preview --host 127.0.0.1 --port 4173 --strictPort",
      url: "http://127.0.0.1:4173/",
      reuseExistingServer: !process.env.CI,
    },
    {
      command: "npx vite preview --host 127.0.0.1 --port 4174 --strictPort",
      cwd: "../web",
      url: "http://127.0.0.1:4174/",
      reuseExistingServer: !process.env.CI,
    },
  ],
});
