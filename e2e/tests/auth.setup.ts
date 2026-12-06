// Signs in once (performing the first-time setup on a fresh hub) and stores the session for all browser projects.
import { test as setup } from "@playwright/test";
import { signIn } from "./helpers.ts";

setup("sign in as admin", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("tw.lang", "de"));
  await signIn(page);
  await page.context().storageState({ path: "test-results/.auth/admin.json" });
});
