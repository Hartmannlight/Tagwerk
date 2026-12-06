// M2 in the browser: printers page, roll change dialog (regression: the dialog used POST instead of PUT, found on real hardware).
import { expect, test } from "@playwright/test";
import { signIn } from "./helpers.ts";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("tw.lang", "de"));
});

test("MED-03 roll change on the printers page (new roll from a profile, old roll to stock)", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/printers");
  const card = page.getByTestId("printer-card").filter({ hasText: "Testdrucker" });
  await expect(card).toBeVisible({ timeout: 15_000 });

  for (const profile of ["57 × 32 mm", "50 × 25 mm"]) {
    await card.getByRole("button", { name: "Rolle wechseln" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("combobox").first().selectOption({ label: profile });
    await dialog.getByRole("button", { name: "Einlegen" }).click();
    await expect(dialog).toBeHidden();
    await expect(card.getByText(new RegExp(`^${profile} –`))).toBeVisible();
  }
});

test("PRN-02 calibration and advanced dialogs save offset, rotation, overrides and label limit", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/printers");
  const card = page.getByTestId("printer-card").filter({ hasText: "Testdrucker" });
  await expect(card).toBeVisible({ timeout: 15_000 });

  await card.getByRole("button", { name: "Kalibrierung" }).click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("Versatz X (mm)").fill("0,5");
  await dialog.getByLabel("Ausgabedrehung").selectOption("180");
  await dialog.getByRole("button", { name: "Speichern" }).click();
  await expect(dialog).toBeHidden();
  await card.getByRole("button", { name: "Kalibrierung" }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Versatz X (mm)")).toHaveValue("0.5");
  await expect(dialog.getByLabel("Ausgabedrehung")).toHaveValue("180");
  await dialog.getByLabel("Versatz X (mm)").fill("0");
  await dialog.getByLabel("Ausgabedrehung").selectOption("0");
  await dialog.getByRole("button", { name: "Speichern" }).click();
  await expect(dialog).toBeHidden();

  await card.getByRole("button", { name: "Erweitert" }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByLabel("Cutter").selectOption("yes");
  await dialog.getByLabel("Etikettenlimit pro Auftrag").fill("250");
  await dialog.getByRole("button", { name: "Speichern" }).click();
  await expect(dialog).toBeHidden();
  await card.getByRole("button", { name: "Erweitert" }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Cutter")).toHaveValue("yes");
  await expect(dialog.getByText("Erkannt: nein").first()).toBeVisible(); // detected value, not the override
  await dialog.getByLabel("Cutter").selectOption("auto");
  await dialog.getByLabel("Etikettenlimit pro Auftrag").fill("");
  await dialog.getByRole("button", { name: "Speichern" }).click();
  await expect(dialog).toBeHidden();
});
