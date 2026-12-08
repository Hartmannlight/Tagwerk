// M9 in the browser: user management, kiosk (D-172), statistics (spec 10.8–10.10).
import { expect, test, type Page } from "@playwright/test";

test.beforeEach(async ({}, info) => {
  test.skip(info.project.name !== "chromium", "studio pages run in Chromium");
});

async function api<T = unknown>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  const r = await page.request.fetch(`/api/v1${path}`, {
    method,
    headers: { "X-Tagwerk-CSRF": "1", ...(body ? { "Content-Type": "application/json" } : {}) },
    data: body ? JSON.stringify(body) : undefined,
  });
  expect(r.ok(), `${method} ${path} → ${r.status()}`).toBeTruthy();
  return (r.status() === 204 ? undefined : await r.json()) as T;
}

test("10.9 system page lists users and the audit log", async ({ page }) => {
  await page.goto("/system");
  await expect(page.getByTestId("users-section").getByTestId("user-row").filter({ hasText: "admin" })).toBeVisible();
  await expect(page.getByTestId("audit-section").getByTestId("audit-row").first()).toBeVisible();
});

test("10.10 a kiosk account lands in the kiosk and prints a released quick format", async ({ page, browser }) => {
  const { items } = await api<{ items: { id: string; name: string }[] }>(page, "GET", "/printers");
  const printer = items.find((x) => x.name === "Testdrucker")!;
  await api(page, "PATCH", "/settings", { kioskPrinterIds: [printer.id], kioskTemplateIds: [] });
  const username = `kiosk${Date.now() % 100000}`;
  const password = `Kiosk-${Date.now()}-x`;
  await api(page, "POST", "/users", { username, password, role: "kiosk" });

  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] }, locale: "de-DE", baseURL: test.info().project.use.baseURL });
  const k = await ctx.newPage();
  await k.goto("/login");
  await k.getByLabel("Benutzername").fill(username);
  await k.getByLabel("Passwort", { exact: true }).fill(password);
  await k.getByRole("button", { name: "Anmelden" }).click();
  await expect(k).toHaveURL(new RegExp(`/kiosk/${printer.id}$`));
  await expect(k.getByTestId("kiosk")).toContainText("Testdrucker");
  // no navigation; app pages send kiosk accounts back
  await expect(k.getByRole("link", { name: "Aufträge" })).toHaveCount(0);
  await k.goto("/jobs");
  await expect(k).toHaveURL(/\/kiosk\//);

  await k.getByTestId("kiosk-template").filter({ hasText: /^Text$/ }).click();
  await k.getByRole("textbox", { name: "Text" }).fill("Werkbank");
  await k.getByRole("button", { name: "+" }).click();
  await expect(k.getByTestId("kiosk-copies")).toHaveText("2");
  await k.getByRole("button", { name: "Drucken" }).click();
  await expect(k.getByRole("status")).toHaveText("Gedruckt", { timeout: 20_000 });

  await k.getByRole("button", { name: "Abmelden" }).click();
  await expect(k).toHaveURL(/\/login$/);
  await ctx.close();
});

test("10.8 statistics page shows totals, breakdown and rolls", async ({ page }) => {
  const { items } = await api<{ items: { id: string; name: string }[] }>(page, "GET", "/printers");
  const printer = items.find((x) => x.name === "Testdrucker")!;
  const job = await api<{ id: string }>(page, "POST", "/print", { template: "qf-text", data: { text: "Statistik" }, printer: printer.id, source: "quick" });
  await expect.poll(async () => (await api<{ state: string }>(page, "GET", `/jobs/${job.id}`)).state, { timeout: 20_000 }).toBe("completed");
  await page.goto("/stats");
  await expect(page.getByTestId("stats-total")).not.toHaveText("–");
  expect(Number((await page.getByTestId("stats-total").innerText()).replace(/\D/g, ""))).toBeGreaterThan(0);
  await expect(page.getByTestId("stats-breakdown")).toContainText("Testdrucker");
  await page.getByTestId("stats-by").selectOption("source");
  await expect(page.getByTestId("stats-breakdown")).toContainText("quick");
  await expect(page.getByTestId("stats-rolls")).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "CSV" }).first().click();
  expect((await download).suggestedFilename()).toMatch(/^tagwerk-statistik-.*\.csv$/);
});
