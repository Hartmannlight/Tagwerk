// Shared E2E helpers (not a spec file).
import { expect, type Page } from "@playwright/test";

const ADMIN = { username: "admin", password: process.env.TAGWERK_E2E_PASSWORD ?? "Werkbank-2026!x" };

export async function signIn(page: Page) {
  await page.goto("/");
  const quick = page.getByRole("textbox", { name: "Text" });
  const setup = page.getByRole("button", { name: "Einrichten" });
  const login = page.getByRole("button", { name: "Anmelden" });
  await expect(quick.or(setup).or(login)).toBeVisible({ timeout: 15_000 });
  if (await setup.isVisible()) {
    const pw = page.locator("input[autocomplete=new-password]");
    await pw.nth(0).fill(ADMIN.password);
    await pw.nth(1).fill(ADMIN.password);
    await page.getByRole("button", { name: "Einrichten" }).click();
  } else if (await login.isVisible()) {
    await page.getByLabel("Benutzername").fill(ADMIN.username);
    await page.getByLabel("Passwort", { exact: true }).fill(ADMIN.password);
    await page.getByRole("button", { name: "Anmelden" }).click();
  }
  await expect(quick).toBeVisible({ timeout: 15_000 });
}
