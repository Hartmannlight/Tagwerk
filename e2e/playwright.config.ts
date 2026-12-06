import { defineConfig, devices } from "@playwright/test";

// One sign-in (the "setup" project also runs the first-time hub setup) shared by all browsers via storage state:
// the hub limits logins to 10 per minute and IP (spec 11), which a sign-in per test would exceed.
const STATE = "test-results/.auth/admin.json";

export default defineConfig({
  testDir: "./tests",
  timeout: 60_000,
  // all browsers share one hub instance
  workers: 1,
  fullyParallel: false,
  reporter: [["list"]],
  use: { baseURL: process.env.TAGWERK_URL ?? "http://127.0.0.1:8080", trace: "retain-on-failure" },
  projects: [
    { name: "setup", testMatch: /auth\.setup\.ts/, use: { ...devices["Desktop Chrome"] } },
    {
      name: "chromium",
      dependencies: ["setup"],
      // new headless mode ("chromium" channel): the headless shell lacks Local Font Access, which also needs a secure
      // context – the E2E hub runs on plain http inside the Docker network (D-156)
      use: {
        ...devices["Desktop Chrome"],
        storageState: STATE,
        channel: "chromium",
        launchOptions: { args: [`--unsafely-treat-insecure-origin-as-secure=${process.env.TAGWERK_URL ?? "http://127.0.0.1:8080"}`] },
      },
    },
    { name: "firefox", dependencies: ["setup"], use: { ...devices["Desktop Firefox"], storageState: STATE } },
    { name: "webkit", dependencies: ["setup"], use: { ...devices["Desktop Safari"], storageState: STATE } },
    { name: "mobile", dependencies: ["setup"], use: { ...devices["Pixel 7"], storageState: STATE } },
  ],
});
